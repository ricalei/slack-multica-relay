import { hasSecret } from "./secret-scan.js";
import { timingSafeEqual } from "node:crypto";
import { loadRelayConfig } from "./config.js";
import { ChiefLedger, applyResult, closeChiefIssue, deliverChiefRound, getChiefIssue,
  idPattern, tsPattern, type ChiefResult } from "./chief-ledger.js";
import { syncCard } from "./chief-dm.js";
import { getIssue } from "./multica-api.js";
import { digest } from "./thread-router.js";
import { startChief } from "./chief.js";

function validToken(token: string, expected: string) {
  const value = Buffer.from(token);
  const wanted = Buffer.from("Bearer " + expected);
  return value.length === wanted.length && timingSafeEqual(value, wanted);
}
const reject = (status: number) => Response.json({ accepted: false }, { status });

interface Report extends ChiefResult {
  id?: string;
  issueId: string;
  revision?: number;
  channelId?: string;
  messageTs?: string;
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
        if (!review && item.status === "open" && item.commentingRevision === item.revision && item.pendingCommentHash) {
          await deliverChiefRound(c, ledger, item, bounded);
        } else {
          if (item.status !== "running") return reject(409);
          if (review) await getIssue(c, data.issueId, bounded);
          else await getChiefIssue(c, data.issueId, bounded);
        }
        applyResult(item, data, c);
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
      if (item.status === "open") await startChief(c, ledger, item, bounded);
      await Promise.all([syncCard(c, ledger, item, bounded), closeChiefIssue(c, item, bounded)]);
      return Response.json({ accepted: true, status: item.status, blocked: !!item.blocked });
    });
  } catch {
    console.warn("chief_callback_failed");
    return reject(503);
  }
}
