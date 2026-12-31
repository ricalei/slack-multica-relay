import { loadRelayConfig, type RelayConfig } from "./config.js";
import { verifySlackSignature } from "./signature.js";
import { ChiefLedger, cardSummary, chiefTarget, finished, idPattern, runHasComment, tsPattern } from "./chief-ledger.js";
import { issueLink, openRevision, showThreadStatus } from "./chief-dm.js";
import { beforeDeadline, validAction } from "./chief.js";
import { isActiveRun, listIssueRuns, type IssueRun } from "./multica-api.js";
import { enqueue } from "./queue.js";
import { digest } from "./thread-router.js";
import { hasSecret } from "./secret-scan.js";

interface Payload {
  type?: string;
  team?: { id?: string };
  user?: { id?: string };
  channel?: { id?: string };
  message?: { ts?: string };
  actions?: Array<{ action_id?: string; value?: string }>;
  trigger_id?: string;
  response_url?: string;
  view?: { callback_id?: string; private_metadata?: string;
    state?: { values?: { instruction?: { note?: { value?: string } } } } };
}

const ack = () => new Response("");

function runTime(run: IssueRun) {
  const { started_at, created_at } = run as IssueRun & { started_at?: string; created_at?: string };
  const time = Date.parse(started_at ?? created_at ?? "");
  return Number.isFinite(time) ? time : 0;
}

async function checkStatus(c: RelayConfig, id: string, revision: number, channel: string, stamp: string,
  responseUrl: string | undefined, start: number, fetchImpl: typeof fetch) {
  if (typeof responseUrl !== "string" ||
      !/^https:\/\/hooks\.slack\.com\/actions\/[\w-]+\/[\w-]+\/[\w-]+$/u.test(responseUrl)) return;
  const bounded = beforeDeadline(fetchImpl, start + 2500);
  const ledger = ChiefLedger.connect(c, bounded);
  const item = await ledger.get(id);
  if (!item || item.status !== "running" || item.executor !== "chief" || item.blocked ||
      c.blockedSenderIds.has(item.requesterId) || item.revision !== revision || item.dmChannelId !== channel ||
      item.dmMessageTs !== stamp || !item.multicaIssueId || !/^[\w-]{1,100}$/u.test(item.multicaIssueId)) return;
  let text = "暂时无法查询后台运行，请稍后重试。";
  let active: IssueRun | undefined;
  try {
    const runs = (await listIssueRuns(c.chief!, item.multicaIssueId, beforeDeadline(bounded, start + 1600)))
      .filter(run => run.agent_id === c.chief!.multicaAssigneeId &&
        (!item.deliveredCommentId || runHasComment(run, item.deliveredCommentId)))
      .sort((a, b) => runTime(b) - runTime(a));
    active = runs.find(isActiveRun);
    if (active) {
      const elapsed = Math.max(0, Math.floor((Date.now() - runTime(active)) / 1000));
      const duration = runTime(active) ? `已耗时 ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒 · ` : "";
      text = `🟢 后台运行中（${duration}状态 \`${active.status}\`）`;
    } else if (!runs.length) {
      text = "⚠️ 暂时无法确认本轮运行状态，尚未收到回执。";
    } else {
      text = `⚠️ 后台运行已结束（最新状态 \`${runs[0].status}\`），尚未收到回执`;
    }
  } catch { console.warn("chief_run_lookup_failed"); }
  // Only hold the item lock for the final recheck and Slack writes. The request budget is 2.5 s.
  await ledger.locked(id, async () => {
    const current = await ledger.get(id);
    if (!current || current.revision !== revision || current.status !== "running" ||
        current.multicaIssueId !== item.multicaIssueId || current.executor !== "chief" ||
        current.dmChannelId !== channel || current.dmMessageTs !== stamp || current.blocked) return;
    const stage = active && current.progressStage && cardSummary(current.progressStage, c);
    text = [text, stage, issueLink(current, c)].filter(Boolean).join("\n");
    if (hasSecret(text, c)) return;
    const feedback = bounded(responseUrl, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text,
        blocks: [{ type: "section", text: { type: "mrkdwn", text, verbatim: true } }] }),
    });
    const [response] = await Promise.allSettled([feedback, active && showThreadStatus(c, current, bounded)]);
    if (response.status === "rejected" || !response.value.ok) console.warn("chief_status_feedback_failed");
  }, 3);
}

export async function routeInteractivity(
  request: Request, fallback: (req: Request) => Promise<Response>,
  env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (request.method !== "POST") return fallback(request);
  const start = Date.now();
  const raw = await request.clone().text();
  let payload: Payload;
  try { payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "null"); }
  catch { return fallback(request); }
  const modal = payload?.type === "view_submission";
  const first = payload?.actions?.[0];
  const actionId = modal ? payload.view?.callback_id : first?.action_id;
  if (typeof actionId !== "string" || !actionId.startsWith("chief_item_")) return fallback(request);
  const secret = env.SLACK_SIGNING_SECRET?.trim();
  if (!secret || !verifySlackSignature(raw, request.headers.get("x-slack-request-timestamp") ?? undefined,
      request.headers.get("x-slack-signature") ?? undefined, secret)) return new Response("", { status: 401 });
  if (!payload.user?.id || payload.user.id !== env.RELAY_OWNER_SLACK_USER_ID?.trim()) {
    console.warn("chief_non_owner_click");
    return ack();
  }
  if (payload.team?.id !== env.SLACK_TEAM_ID?.trim() || !payload.team?.id) return ack();
  try {
    const c = loadRelayConfig(env);
    if (!c.chief || c.blockedSenderIds.has(payload.user.id)) return ack();
    const action = actionId.slice("chief_item_".length);
    if (modal ? action !== "revise" : payload.type !== "block_actions" || payload.actions?.length !== 1) return ack();
    const rawRef = modal ? payload.view?.private_metadata : first?.value;
    if (typeof rawRef !== "string") return ack();
    const parts = rawRef.split(":");
    const [id, version] = parts;
    const channel = modal ? parts[2] : payload.channel?.id;
    const stamp = modal ? parts[3] : payload.message?.ts;
    const revision = Number(version);
    if (parts.length !== (modal ? 4 : action === "send" ? 3 : 2) || version !== String(revision) ||
        !idPattern.test(id) || !Number.isSafeInteger(revision) ||
        !channel || !/^D[A-Z0-9]+$/u.test(channel) || !stamp || !tsPattern.test(stamp)) return ack();
    if (!modal && action === "status") {
      if (revision < 1) return ack();
      try { await checkStatus(c, id, revision, channel, stamp, payload.response_url, start, fetchImpl); }
      catch { console.warn("chief_status_feedback_failed"); }
      return ack();
    }
    if (!modal && action === "revise") {
      if (!payload.trigger_id) return ack();
      const item = await ChiefLedger.connect(c, fetchImpl).get(id);
      if (!item || finished(item) || item.blocked || item.revision !== revision ||
          item.dmChannelId !== channel || item.dmMessageTs !== stamp) return ack();
      await openRevision(c, payload.trigger_id, [id, revision, channel, stamp].join(":"), fetchImpl);
      return ack();
    }
    const note = modal ? payload.view?.state?.values?.instruction?.note?.value?.trim() : undefined;
    if (modal && (!note || hasSecret(note, c))) {
      console.warn("chief_note_rejected");
      return Response.json({ response_action: "errors", errors: { instruction: "请填写补充说明并移除疑似凭据。" } });
    }
    const job = { routeId: "chief", kind: "action", action, channel, stamp, id, revision, note,
      draftHash: action === "send" ? parts[2] : undefined,
      target: chiefTarget(c), teamId: c.teamId, user: payload.user.id };
    if (!validAction(job)) return ack();
    const response = await enqueue(job, "chief:" + digest(JSON.stringify(job)), "chief:" + id, c, start, fetchImpl);
    return response.ok ? ack() : response;
  } catch {
    console.warn("chief_interactivity_failed");
    return new Response("", { status: 503 });
  }
}
