import { loadRelayConfig } from "./config.js";
import { verifySlackSignature } from "./signature.js";
import { ChiefLedger, chiefTarget, finished, idPattern, tsPattern } from "./chief-ledger.js";
import { openRevision } from "./chief-dm.js";
import { validAction } from "./chief.js";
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
  view?: { callback_id?: string; private_metadata?: string;
    state?: { values?: { instruction?: { note?: { value?: string } } } } };
}

const ack = () => new Response("");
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
    if (parts.length !== (modal ? 4 : 2) || !idPattern.test(id) || !Number.isSafeInteger(revision) ||
        !channel || !/^D[A-Z0-9]+$/u.test(channel) || !stamp || !tsPattern.test(stamp)) return ack();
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
      target: chiefTarget(c), teamId: c.teamId, user: payload.user.id };
    if (!validAction(job)) return ack();
    const response = await enqueue(job, "chief:" + digest(JSON.stringify(job)), "chief:" + id, c, start, fetchImpl);
    return response.ok ? ack() : response;
  } catch {
    console.warn("chief_interactivity_failed");
    return new Response("", { status: 503 });
  }
}
