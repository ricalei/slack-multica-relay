import { verifySlackSignature } from "./signature.js";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";
import { loadDigestSnapshot, VALID_DIGEST_GROUPS, type DigestGroupKey } from "./digest-snapshot.js";
import {
  buildDigestModalView,
  DIGEST_MODAL_CALLBACK_ID,
  DIGEST_MODAL_FILTER_GROUP_ACTION_ID,
  DIGEST_MODAL_FILTER_OWNER_ACTION_ID,
  DIGEST_MODAL_OPEN_ACTION_ID,
  GROUP_ORDER,
  MAX_MODAL_RENDERED_ITEMS,
  parseDigestModalMeta,
  refreshDigestModal,
  updateDigestModalView,
  type DigestModalMeta,
} from "./digest-modal-view.js";

export {
  buildDigestModalView,
  DIGEST_MODAL_CALLBACK_ID,
  DIGEST_MODAL_FILTER_GROUP_ACTION_ID,
  DIGEST_MODAL_FILTER_OWNER_ACTION_ID,
  DIGEST_MODAL_OPEN_ACTION_ID,
  parseDigestModalMeta,
  refreshDigestModal,
  updateDigestModalView,
  type DigestModalMeta,
};

const DEFAULT_SENTRY_ORG = "moego-ey";
const DEFAULT_MULTICA_WEB_BASE = "https://multica.devops.moego.dev/finance";
const MAX_BODY_BYTES = 256 * 1024;
const SNAPSHOT_VAL_RE = /^snap:([a-f0-9]{8,32})$/i;
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/u;
const CHANNEL_ID_RE = /^[CG][A-Z0-9]+$/u;
const ORG_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const RESPONSE_URL_RE = /^https:\/\/hooks\.slack\.com\/actions\/[\w-]+\/[\w-]+\/[\w-]+$/u;

export interface DigestModalRuntime {
  signingSecrets: string[];
  botToken: string;
  sentryOrg: string;
  multicaWebBase: string;
  teamId?: string;
  allowedSenderIds: Set<string>;
  blockedSenderIds: Set<string>;
  allowedChannelIds?: Set<string>;
  store?: ThreadStore;
  fetchImpl: typeof fetch;
}

interface SlackModalPayload {
  type?: string;
  trigger_id?: string;
  team?: { id?: string };
  user?: { id?: string };
  channel?: { id?: string };
  response_url?: string;
  message?: { ts?: string; thread_ts?: string };
  view?: { id?: string; callback_id?: string; private_metadata?: string };
  actions?: Array<{
    action_id?: string;
    value?: string;
    selected_option?: { value?: string };
  }>;
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const v of values) {
    const trimmed = (v ?? "").trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function parseExplicitUserIds(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((s) => s.trim()).filter((p) => SLACK_USER_ID_RE.test(p)));
}

function resolveAllowedSenderIds(env: Record<string, string | undefined>): Set<string> {
  for (const candidate of [
    env.SENTRY_ACTION_ALLOWED_SENDER_IDS,
    env.SLACK_PROGRESS_ALLOWED_SENDER_IDS,
    env.RELAY_OWNER_SLACK_USER_ID,
  ]) {
    const parsed = parseExplicitUserIds(candidate);
    if (parsed.size > 0) return parsed;
  }
  return new Set();
}

export function loadDigestModalRuntime(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  storeOverride?: ThreadStore,
): DigestModalRuntime {
  const signingSecrets = [
    ...new Set(
      [env.SLACK_INTERN_SIGNING_SECRET, env.SLACK_RICA_INTERN_SIGNING_SECRET, env.SLACK_PROGRESS_SIGNING_SECRET]
        .map((s) => (s ?? "").trim())
        .filter(Boolean),
    ),
  ];
  const botToken = firstNonEmpty(env.SLACK_INTERN_BOT_TOKEN, env.SLACK_RICA_INTERN_BOT_TOKEN, env.SLACK_PROGRESS_BOT_TOKEN);
  const rawOrg = firstNonEmpty(env.SENTRY_ORG, DEFAULT_SENTRY_ORG);
  const rawChannels = firstNonEmpty(env.SENTRY_ACTION_ALLOWED_CHANNEL_IDS);
  const allowedChannelIds = rawChannels
    ? new Set(rawChannels.split(",").map((c) => c.trim()).filter((c) => CHANNEL_ID_RE.test(c)))
    : undefined;
  const kvUrl = (env.KV_REST_API_URL ?? "").trim();
  const kvToken = (env.KV_REST_API_TOKEN ?? "").trim();
  return {
    signingSecrets,
    botToken,
    sentryOrg: ORG_SLUG_RE.test(rawOrg) ? rawOrg : DEFAULT_SENTRY_ORG,
    multicaWebBase: DEFAULT_MULTICA_WEB_BASE,
    teamId: (env.SLACK_TEAM_ID ?? "").trim() || undefined,
    allowedSenderIds: resolveAllowedSenderIds(env),
    blockedSenderIds: parseExplicitUserIds(env.SLACK_BLOCKED_SENDER_IDS),
    allowedChannelIds,
    store: storeOverride ?? (kvUrl && kvToken ? new UpstashThreadStore(kvUrl, kvToken, fetchImpl) : undefined),
    fetchImpl,
  };
}

async function sendNotice(fetchImpl: typeof fetch, responseUrl: string | undefined, text: string): Promise<Response> {
  if (typeof responseUrl === "string" && RESPONSE_URL_RE.test(responseUrl.trim())) {
    await fetchImpl(responseUrl.trim(), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
      signal: AbortSignal.timeout(2_000),
    }).catch(() => {});
  }
  return new Response("", { status: 200 });
}

export async function routeDigestModalInteractivity(
  request: Request,
  fallback: (req: Request) => Promise<Response>,
  runtimeOverride?: DigestModalRuntime,
): Promise<Response> {
  if (request.method !== "POST") return fallback(request);
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const rawBody = await request.clone().text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  let payload: SlackModalPayload;
  try {
    payload = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "null") as SlackModalPayload;
  } catch {
    return fallback(request);
  }
  const action = payload?.type === "block_actions" ? payload.actions?.[0] : undefined;
  const actionId = action?.action_id ?? "";
  const isOpen = actionId === DIGEST_MODAL_OPEN_ACTION_ID;
  const isFilterGroup = actionId === DIGEST_MODAL_FILTER_GROUP_ACTION_ID;
  const isFilterOwner = actionId === DIGEST_MODAL_FILTER_OWNER_ACTION_ID;
  if (!isOpen && !isFilterGroup && !isFilterOwner) return fallback(request);

  const runtime = runtimeOverride ?? loadDigestModalRuntime();
  if (runtime.signingSecrets.length === 0 || !runtime.botToken || !runtime.teamId || !runtime.store) {
    return Response.json({ error: "interactivity_not_configured" }, { status: 503 });
  }
  const ts = request.headers.get("x-slack-request-timestamp") ?? undefined;
  const sig = request.headers.get("x-slack-signature") ?? undefined;
  if (!runtime.signingSecrets.some((s) => verifySlackSignature(rawBody, ts, sig, s))) {
    return Response.json({ error: "invalid_signature" }, { status: 401 });
  }
  if (payload.team?.id !== runtime.teamId) {
    return Response.json({ error: "team_mismatch" }, { status: 403 });
  }
  const clickerId = payload.user?.id ?? "";
  if (!clickerId || !runtime.allowedSenderIds.has(clickerId) || runtime.blockedSenderIds.has(clickerId)) {
    return sendNotice(runtime.fetchImpl, payload.response_url, "无权打开 FinTech 快捷处置面板，请联系值守管理员。");
  }

  if (isOpen) {
    if (runtime.allowedChannelIds && (!payload.channel?.id || !runtime.allowedChannelIds.has(payload.channel.id))) {
      return sendNotice(runtime.fetchImpl, payload.response_url, "当前频道未开启 FinTech 快捷处置面板权限。");
    }
    const m = SNAPSHOT_VAL_RE.exec(action?.value ?? "");
    if (!m || !payload.trigger_id) {
      return sendNotice(runtime.fetchImpl, payload.response_url, "处置面板数据异常，请稍后重试。");
    }
    const snap = await loadDigestSnapshot(runtime.store, m[1]!).catch(() => null);
    if (!snap) {
      return sendNotice(
        runtime.fetchImpl,
        payload.response_url,
        "该早报的处置面板快照已过期或不存在，请直接去 Sentry / Multica 操作。",
      );
    }
    const defaultGroup: "all" | DigestGroupKey =
      snap.items.length <= MAX_MODAL_RENDERED_ITEMS
        ? "all"
        : (GROUP_ORDER.find((g) => snap.items.some((it) => it.group === g)) ?? "all");
    const view = buildDigestModalView(snap, {
      group: defaultGroup,
      owner: "all",
      channelId: payload.channel?.id,
      receiptThreadTs: payload.message?.thread_ts || payload.message?.ts,
      sentryOrg: runtime.sentryOrg,
      multicaWebBase: runtime.multicaWebBase,
    });
    try {
      const resp = await runtime.fetchImpl("https://slack.com/api/views.open", {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${runtime.botToken}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ trigger_id: payload.trigger_id, view }),
        signal: AbortSignal.timeout(2_500),
      });
      const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      if (!resp.ok || !data.ok) {
        console.warn("[digest-modal] views_open_failed", data.error ?? resp.status);
        return sendNotice(runtime.fetchImpl, payload.response_url, "打开快捷处置弹窗失败，请稍后重试。");
      }
    } catch (err) {
      console.warn("[digest-modal] views_open_exception", err);
      return sendNotice(runtime.fetchImpl, payload.response_url, "打开快捷处置弹窗失败，请稍后重试。");
    }
    return new Response("", { status: 200 });
  }

  const meta = parseDigestModalMeta(payload.view);
  if (!meta) return new Response("", { status: 200 });
  if (runtime.allowedChannelIds && (!meta.channelId || !runtime.allowedChannelIds.has(meta.channelId))) {
    return new Response("", { status: 200 });
  }
  const snap = await loadDigestSnapshot(runtime.store, meta.snapshotId).catch(() => null);
  if (!snap) return new Response("", { status: 200 });
  const selected = action?.selected_option?.value ?? "all";
  const nextGroup: "all" | DigestGroupKey = isFilterGroup
    ? selected === "all" || VALID_DIGEST_GROUPS.has(selected as DigestGroupKey)
      ? (selected as "all" | DigestGroupKey)
      : "all"
    : meta.group;
  const decodedOwner = selected === "all" ? "all" : (selected.startsWith("o:") ? selected.slice(2) : selected).slice(0, 48) || "all";
  const nextOwner = isFilterOwner ? decodedOwner : meta.owner;
  const view = buildDigestModalView(snap, {
    group: nextGroup,
    owner: nextOwner,
    channelId: meta.channelId,
    receiptThreadTs: meta.receiptThreadTs,
    sentryOrg: runtime.sentryOrg,
    multicaWebBase: runtime.multicaWebBase,
  });
  await updateDigestModalView({ botToken: runtime.botToken, fetchImpl: runtime.fetchImpl, viewId: meta.viewId, view }).catch(
    (err) => console.warn("[digest-modal] filter_update_failed", err),
  );
  return new Response("", { status: 200 });
}
