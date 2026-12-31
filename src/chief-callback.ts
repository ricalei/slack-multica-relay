import { hasSecret } from "./secret-scan.js";
import { timingSafeEqual } from "node:crypto";
import { loadRelayConfig, type RelayConfig } from "./config.js";
import { ChiefLedger, applyResult, blockSecret, cardSummary, closeChiefIssue, deliverChiefRound, getChiefIssue,
  idPattern, tsPattern, unsafeOwnerText, type ChiefResult, type LedgerItem } from "./chief-ledger.js";
import { detailText, formatDetailMrkdwn, redactSensitiveLinks, sendThreadReply, showThreadStatus, stageLimit, syncCard, updateProgressCard } from "./chief-dm.js";
import { getIssue } from "./multica-api.js";
import { digest } from "./thread-router.js";
import { beforeDeadline, startChief } from "./chief.js";

function validToken(token: string, expected: string) {
  const value = Buffer.from(token);
  const wanted = Buffer.from("Bearer " + expected);
  return value.length === wanted.length && timingSafeEqual(value, wanted);
}
const reject = (status: number) => Response.json({ accepted: false }, { status });

interface Report extends ChiefResult {
  kind?: string;
  status?: string;
  loadingMessages?: string[];
  id?: string;
  issueId: string;
  revision?: number;
  channelId?: string;
  messageTs?: string;
}

function validStage(value: unknown, c: RelayConfig): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= stageLimit &&
    !/[\p{Cc}\p{Cs}\u2028\u2029<>]|https?:|www\.|%[\da-f]{2}/iu.test(value) &&
    !!cardSummary(value, c) && !unsafeOwnerText(value.trim(), c);
}

function validResult(data: Report, review: boolean) {
  if (!data || typeof data.issueId !== "string" || !/^[\w-]{1,100}$/u.test(data.issueId) ||
      typeof data.summary !== "string" || !data.summary.trim() || data.summary.length > 500 ||
      [data.details, data.draftReply].some(v => v !== undefined && (typeof v !== "string" || v.length > 8000))) return false;
  if (review) return typeof data.channelId === "string" && /^[CG][A-Z0-9]+$/u.test(data.channelId) &&
    typeof data.messageTs === "string" && tsPattern.test(data.messageTs) && typeof data.outcome === "string" &&
    ["approved", "blocked", "not_review"].includes(data.outcome) && !data.draftReply && !data.tier;
  return typeof data.id === "string" && idPattern.test(data.id) && Number.isSafeInteger(data.revision) &&
    !data.outcome && typeof data.tier === "string" && ["semi", "manual", "fyi"].includes(data.tier);
}

// Only the signed Owner mention for this round can publish. DM notes and handoffs retain entryType.
async function deliverResultCard(c: RelayConfig, ledger: ChiefLedger, item: LedgerItem, fetchImpl: typeof fetch,
  originalDraft?: string) {
  await syncCard(c, ledger, item, fetchImpl);
  if (!originalDraft || originalDraft !== item.draftReply || item.tier === "manual") return;
  if (item.autoReplyRevision !== item.revision || item.requesterId !== c.ownerSlackUserId ||
      item.ownerMessage?.channel !== item.channelId || item.ownerMessage.stamp !== item.messageTs ||
      item.threadReply !== "eligible" || !item.dmChannelId || !item.dmMessageTs) return;
  try {
    await sendThreadReply(c, ledger, item, digest(originalDraft), fetchImpl, true);
  } catch {
    // The DM result is committed. Repair only from durable state, never infer a successful POST.
    console.warn("chief_auto_reply_failed");
    const saved = await ledger.get(item.id).catch(() => undefined);
    if (saved) await updateProgressCard(c, saved, fetchImpl).catch(() => undefined);
  }
}

export async function chiefCallback(request: Request, env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (!["GET", "POST"].includes(request.method)) return reject(405);
  try {
    const c = loadRelayConfig(env);
    if (!c.chief) return reject(404);
    const auth = request.headers.get("authorization") ?? "";
    const review = validToken(auth, c.chief.reviewToken);
    if (!review && !validToken(auth, c.chief.callbackToken)) return reject(401);
    const deadline = AbortSignal.timeout(45000);
    const bounded: typeof fetch = (url, init = {}) => fetchImpl(url, { ...init,
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
    const ledger = ChiefLedger.connect(c, bounded);
    if (request.method === "GET") {
      if (review) return reject(403);
      const params = new URL(request.url).searchParams;
      if (params.size) {
        const id = params.get("id");
        if (!id || !idPattern.test(id)) return reject(400);
        const current = await ledger.currentOwnerIssue(id, params.get("revision"), params.get("issueId"), c);
        return Response.json({ current }, { headers: { "cache-control": "no-store" } });
      }
      const items = (await ledger.listOpen()).map(row => hasSecret(row.summary, c)
        ? { ...row, summary: "敏感内容已拦截" } : row);
      return Response.json({ items }, { headers: { "cache-control": "no-store" } });
    }
    let data: Report;
    try { data = await request.json() as Report; } catch { return reject(400); }
    if (data?.kind === "progress") {
      if (review) return reject(403);
      const { id, revision, issueId, status, loadingMessages } = data;
      if (typeof id !== "string" || !idPattern.test(id) || !Number.isSafeInteger(revision) || revision! < 1 ||
          typeof issueId !== "string" || !/^[\w-]{1,100}$/u.test(issueId) || !validStage(status, c) ||
          (loadingMessages !== undefined && (!Array.isArray(loadingMessages) || !loadingMessages.length ||
            loadingMessages.length > 10 || !loadingMessages.every(message => validStage(message, c))))) return reject(400);
      return await ledger.locked(id, async () => {
        const item = await ledger.get(id);
        if (!item || item.executor !== "chief" || item.blocked || item.revision !== revision) return reject(409);
        // An issue or comment can start a run before Relay recovers a lost POST response.
        if (item.status === "open" && ((item.creating && !item.multicaIssueId) ||
            (item.multicaIssueId === issueId && item.commentingRevision === revision && item.pendingCommentHash)))
          return Response.json({ accepted: false }, { status: 409, headers: { "x-chief-delivery": "pending" } });
        if (item.status !== "running" || item.multicaIssueId !== issueId) return reject(409);
        try { await getChiefIssue(c, issueId, beforeDeadline(bounded, Date.now() + 2000)); }
        catch (error) {
          if (error instanceof Error && error.message === "invalid_issue_scope") return reject(409);
          throw error;
        }
        item.progressStage = status;
        item.progressAt = new Date().toISOString();
        await ledger.save(item, true);
        await updateProgressCard(c, item, bounded);
        await showThreadStatus(c, item, bounded, loadingMessages);
        return Response.json({ accepted: true, status: "running", blocked: false });
      });
    }
    if (!validResult(data, review)) return reject(400);
    const id = review ? digest([c.teamId, data.channelId, data.messageTs].join(":")) : data.id!;
    const hash = digest(JSON.stringify([data.issueId, data.revision, data.outcome, data.tier,
      data.summary, data.details, data.draftReply]));
    return await ledger.locked(id, async () => {
      const item = await ledger.get(id);
      if (!item) return reject(409);
      if (item.resultHash !== hash) {
        if (item.executor !== (review ? "review" : "chief") || item.multicaIssueId !== data.issueId ||
            (!review && item.revision !== data.revision)) return reject(409);
        const recovering = !review && item.status === "open" && item.commentingRevision === item.revision && item.pendingCommentHash;
        if (item.status !== "running" && !recovering) return reject(409);
        if (review) await getIssue(c, data.issueId, bounded);
        else if ((await getChiefIssue(c, data.issueId, bounded)).terminal) return reject(409);
        if (recovering) await deliverChiefRound(c, ledger, item, bounded);
        if (cardSummary(data.summary, c) === undefined || formatDetailMrkdwn(detailText(data), c) === undefined)
          blockSecret(item);
        else applyResult(item, { ...data, summary: redactSensitiveLinks(data.summary, c),
          details: data.details && redactSensitiveLinks(data.details, c),
          draftReply: data.draftReply && redactSensitiveLinks(data.draftReply, c) }, c);
        item.resultHash = hash;
        if (data.outcome === "not_review" && !item.blocked && item.entryType === "pr_review") {
          await ledger.setReviewContext(ledger.reviewKey({ ...item, teamId: c.teamId }), id, true);
          item.entryType = "mention";
          item.executor = "chief";
          item.revision++;
          item.tier = "semi";
          item.status = "open";
          item.multicaIssueId = undefined; // The previous mapping belongs to Router.
        }
        await ledger.save(item);
      }
      const starting = item.status === "open";
      if (starting) await startChief(c, ledger, item, bounded);
      if (item.status !== "running") await showThreadStatus(c, item, bounded);
      await deliverResultCard(c, ledger, item, bounded, data.draftReply);
      await closeChiefIssue(c, item, bounded);
      if (starting && item.status === "running") await showThreadStatus(c, item, bounded);
      return Response.json({ accepted: true, status: item.status, blocked: !!item.blocked });
    });
  } catch {
    console.warn("chief_callback_failed");
    return reject(503);
  }
}
