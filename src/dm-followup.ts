import { randomUUID } from "node:crypto";
import { verifySlackSignature } from "./signature.js";
import { getDutyIssue, type ApiConfig } from "./multica-api.js";
import { enqueueDmCardEnrich, type QueueTarget } from "./queue.js";
import { extractIssueDescriptionSummary } from "./dm-summary.js";
export { extractIssueDescriptionSummary, extractLatestCommentSummary } from "./dm-summary.js";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";
import {
  DM_CARD_ACTION_PREFIX,
  buildDmFollowupCard,
  clipText,
  escapeMrkdwn,
  handleDmCardAction,
  loadDmFollowers,
  type DmCardStatus,
} from "./dm-followup-card.js";

export { DM_CARD_ACTION_PREFIX, buildDmFollowupCard, cleanFollowupTitle, setDmThreadThinkingStatus, updateDmFollowupCardVisual, type DmCardStatus } from "./dm-followup-card.js";
export const DM_FOLLOWUP_ACTION_PREFIX = "fintech_dm_followup";
export const DM_FOLLOWUP_THREAD_KEY_PREFIX = "dm_followup_thread";
const DM_CARD_TTL_SECONDS = 30 * 24 * 60 * 60;
export const DM_THREAD_TTL_SECONDS = 90 * 24 * 60 * 60;
const DM_LOCK_TTL_SECONDS = 30;
const MAX_BODY_BYTES = 256 * 1024;
const REQUEST_BUDGET_MS = 2_900;
export const DEFAULT_DUTY_PROJECT_ID = "76b3be44-d4c9-49bc-8ea6-93cee13fd4fd";
const DEFAULT_WORKSPACE_URL = "https://moegoworkspace.slack.com";

const ACTION_ID_RE = /^fintech_dm_followup:[A-Za-z0-9_.:-]{1,80}$/u;
const MULTICA_ID_RE = /^[0-9a-fA-F-]{8,64}$/u;
const FIN_IDENT_RE = /^FIN-[1-9][0-9]{0,7}$/u;
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/u;
const CHANNEL_ID_RE = /^[CG][A-Z0-9]+$/u;
const DM_CHANNEL_ID_RE = /^D[A-Z0-9]+$/u;
const TS_RE = /^\d+\.\d{1,6}$/u;
const SLACK_TEAM_ID_RE = /^[TE][A-Z0-9]+$/u;
const SOURCE_PERMALINK_RE = /^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[CG][A-Z0-9]+\/p\d+(?:\?thread_ts=\d+\.\d{1,6}&cid=[CG][A-Z0-9]+)?$/u;
const RESPONSE_URL_RE = /^https:\/\/hooks\.slack\.com\/actions\/[\w-]+\/[\w-]+\/[\w-]+$/u;

export interface DmFollowupBinding {
  teamId: string;
  dmChannelId: string;
  dmMessageTs: string;
  clickerId: string;
  multicaIssueId: string;
  identifier: string;
  title: string;
  summary?: string;
  status?: string;
  cardStatus?: DmCardStatus;
  sourceChannelId?: string;
  sourceThreadTs?: string;
  sourceMessageTs?: string;
  sourcePermalink?: string;
  createdAt: string;
}

export interface DmFollowupRuntime {
  signingSecrets: string[];
  botToken: string;
  teamId?: string;
  allowedSenderIds: Set<string>;
  allowAllSenders: boolean;
  blockedSenderIds: Set<string>;
  allowedChannelIds: Set<string>;
  allowAllChannels: boolean;
  blockedChannelIds: Set<string>;
  workspaceUrl: string;
  multica?: ApiConfig;
  queue?: QueueTarget;
  store?: ThreadStore;
  fetchImpl: typeof fetch;
}

interface SlackActionPayload {
  type?: string;
  team?: { id?: string };
  user?: { id?: string };
  channel?: { id?: string };
  response_url?: string;
  container?: { thread_ts?: string; message_ts?: string };
  message?: { ts?: string; thread_ts?: string };
  actions?: Array<{ type?: string; action_id?: string; value?: string }>;
}

interface StoredCardReceipt {
  dmChannelId: string;
  dmMessageTs: string;
  permalink: string;
  identifier: string;
  createdAt: string;
}

const firstNonEmpty = (...values: Array<string | undefined>): string =>
  values.map((v) => (v ?? "").trim()).find((v) => v.length > 0) ?? "";

function sanitizeHttpsUrl(raw: string | undefined, hostCheck: (host: string) => boolean): string | undefined {
  const s = (raw ?? "").trim().replace(/\/+$/u, "");
  if (!s) return undefined;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return undefined;
    return hostCheck(u.hostname.toLowerCase()) ? u.origin + u.pathname.replace(/\/+$/u, "") : undefined;
  } catch {
    return undefined;
  }
}

function parseExplicitIds(raw: string | undefined, re: RegExp): Set<string> {
  return new Set((raw ?? "").split(",").map((s) => s.trim()).filter((p) => re.test(p)));
}

function parsePolicy(candidates: Array<string | undefined>, re: RegExp): { ids: Set<string>; all: boolean } {
  for (const raw of candidates) {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) continue;
    if (trimmed.toLowerCase() === "all") return { ids: new Set(), all: true };
    // Fail closed on the first explicit non-empty override; never fall through to a wider fallback.
    return { ids: parseExplicitIds(trimmed, re), all: false };
  }
  return { ids: new Set(), all: false };
}

const boundedMs = (deadline: number, minMs: number, maxMs: number): number =>
  Math.max(minMs, Math.min(maxMs, deadline - Date.now()));

function slackPermalink(workspaceUrl: string, channelId: string, ts: string, threadTs?: string): string {
  const base = `${workspaceUrl}/archives/${channelId}/p${ts.replace(".", "")}`;
  return threadTs && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channelId}` : base;
}

export function dmFollowupThreadKey(teamId: string, dmChannelId: string, dmThreadTs: string): string {
  return `${DM_FOLLOWUP_THREAD_KEY_PREFIX}:${teamId}:${dmChannelId}:${dmThreadTs}`;
}

export async function lookupDmFollowupBinding(
  store: ThreadStore, teamId: string, dmChannelId: string, dmThreadTs: string, senderUserId?: string,
): Promise<DmFollowupBinding | undefined> {
  return (await readDmFollowupSnapshot(store, teamId, dmChannelId, dmThreadTs, senderUserId))?.binding;
}

export async function readDmFollowupSnapshot(
  store: ThreadStore, teamId: string, dmChannelId: string, dmThreadTs: string, senderUserId?: string,
): Promise<{ raw: string; binding: DmFollowupBinding } | undefined> {
  if (!SLACK_TEAM_ID_RE.test(teamId) || !DM_CHANNEL_ID_RE.test(dmChannelId) || !TS_RE.test(dmThreadTs)) return undefined;
  if (!senderUserId || !SLACK_USER_ID_RE.test(senderUserId)) return undefined;
  const raw = await store.get(dmFollowupThreadKey(teamId, dmChannelId, dmThreadTs));
  if (!raw) return undefined;
  try {
    const p = JSON.parse(raw) as Partial<DmFollowupBinding>;
    if (
      p.teamId !== teamId || p.dmChannelId !== dmChannelId || p.dmMessageTs !== dmThreadTs ||
      !p.multicaIssueId || !MULTICA_ID_RE.test(p.multicaIssueId) ||
      !p.clickerId || !SLACK_USER_ID_RE.test(p.clickerId) || p.clickerId !== senderUserId ||
      typeof p.title !== "string"
    ) return undefined;
    const identifier = typeof p.identifier === "string" && FIN_IDENT_RE.test(p.identifier.trim()) ? p.identifier.trim() : "";
    const sourcePermalink = typeof p.sourcePermalink === "string" && SOURCE_PERMALINK_RE.test(p.sourcePermalink)
      ? p.sourcePermalink
      : undefined;
    const binding: DmFollowupBinding = {
      teamId, dmChannelId, dmMessageTs: dmThreadTs, clickerId: p.clickerId, multicaIssueId: p.multicaIssueId,
      identifier, title: clipText(p.title, 120),
      ...(typeof p.summary === "string" && p.summary.trim() ? { summary: clipText(p.summary, 200) } : {}),
      ...(typeof p.status === "string" ? { status: clipText(p.status, 32) } : {}),
      ...(p.cardStatus === "following" || p.cardStatus === "thinking" || p.cardStatus === "done" || p.cardStatus === "archived"
        ? { cardStatus: p.cardStatus }
        : {}),
      ...(typeof p.sourceChannelId === "string" && CHANNEL_ID_RE.test(p.sourceChannelId) ? { sourceChannelId: p.sourceChannelId } : {}),
      ...(typeof p.sourceThreadTs === "string" && TS_RE.test(p.sourceThreadTs) ? { sourceThreadTs: p.sourceThreadTs } : {}),
      ...(typeof p.sourceMessageTs === "string" && TS_RE.test(p.sourceMessageTs) ? { sourceMessageTs: p.sourceMessageTs } : {}),
      ...(sourcePermalink ? { sourcePermalink } : {}),
      createdAt: typeof p.createdAt === "string" ? p.createdAt : "",
    };
    return { raw, binding };
  } catch {
    return undefined;
  }
}

export function loadDmFollowupRuntime(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  storeOverride?: ThreadStore,
): DmFollowupRuntime {
  const signingSecrets = [...new Set(
    [env.SLACK_INTERN_SIGNING_SECRET, env.SLACK_RICA_INTERN_SIGNING_SECRET, env.SLACK_PROGRESS_SIGNING_SECRET]
      .map((s) => (s ?? "").trim()).filter(Boolean),
  )];
  const senderPolicy = parsePolicy(
    [env.DM_FOLLOWUP_ALLOWED_SENDER_IDS, env.SLACK_PROGRESS_ALLOWED_SENDER_IDS, env.RELAY_OWNER_SLACK_USER_ID],
    SLACK_USER_ID_RE,
  );
  const channelPolicy = parsePolicy(
    [env.DM_FOLLOWUP_ALLOWED_CHANNEL_IDS, env.SLACK_PROGRESS_CHANNEL_ID],
    CHANNEL_ID_RE,
  );
  const multicaBase = sanitizeHttpsUrl(env.MULTICA_API_BASE_URL, () => true);
  const multicaToken = firstNonEmpty(env.MULTICA_API_TOKEN);
  const multicaWorkspaceId = firstNonEmpty(env.MULTICA_PROGRESS_WORKSPACE_ID, env.MULTICA_WORKSPACE_ID);
  const multicaProjectId = firstNonEmpty(env.SENTRY_DUTY_MULTICA_PROJECT_ID, DEFAULT_DUTY_PROJECT_ID);
  const kvUrl = (env.KV_REST_API_URL ?? "").trim();
  const kvToken = (env.KV_REST_API_TOKEN ?? "").trim();
  const queueUrl = sanitizeHttpsUrl(env.QSTASH_URL?.trim() || "https://qstash.upstash.io", () => true);
  const consumerUrl = sanitizeHttpsUrl(env.RELAY_CONSUMER_URL, () => true);
  const queueToken = env.QSTASH_TOKEN?.trim();
  return {
    signingSecrets,
    botToken: firstNonEmpty(env.SLACK_INTERN_BOT_TOKEN, env.SLACK_RICA_INTERN_BOT_TOKEN, env.SLACK_PROGRESS_BOT_TOKEN),
    teamId: (env.SLACK_TEAM_ID ?? "").trim() || undefined,
    allowedSenderIds: senderPolicy.ids,
    allowAllSenders: senderPolicy.all,
    blockedSenderIds: parseExplicitIds(env.SLACK_BLOCKED_SENDER_IDS, SLACK_USER_ID_RE),
    allowedChannelIds: channelPolicy.ids,
    allowAllChannels: channelPolicy.all,
    blockedChannelIds: parseExplicitIds(env.SLACK_BLOCKED_CHANNEL_IDS, CHANNEL_ID_RE),
    workspaceUrl: sanitizeHttpsUrl(env.SLACK_WORKSPACE_URL, (h) => h.endsWith(".slack.com")) ?? DEFAULT_WORKSPACE_URL,
    multica: multicaBase && multicaToken && multicaWorkspaceId && multicaProjectId
      ? { multicaApiBaseUrl: multicaBase, multicaApiToken: multicaToken, multicaWorkspaceId, multicaProjectId }
      : undefined,
    queue: queueUrl && consumerUrl && queueToken ? { queueUrl, consumerUrl, queueToken } : undefined,
    store: storeOverride ?? (kvUrl && kvToken ? new UpstashThreadStore(kvUrl, kvToken, fetchImpl) : undefined),
    fetchImpl,
  };
}

async function slackPost(
  runtime: DmFollowupRuntime,
  method: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const resp = await runtime.fetchImpl(`https://slack.com/api/${method}`, {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${runtime.botToken}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`slack_${method}_http_${resp.status}`);
  const data = (await resp.json()) as Record<string, unknown>;
  if (!data.ok) throw new Error(`slack_${method}_error:${String(data.error ?? "unknown")}`);
  return data;
}

async function replyEphemeral(
  runtime: DmFollowupRuntime,
  opts: { channelId?: string; userId?: string; threadTs?: string; responseUrl?: string; text: string; timeoutMs: number },
): Promise<Response> {
  if (opts.channelId && opts.userId) {
    try {
      await slackPost(runtime, "chat.postEphemeral", {
        channel: opts.channelId, user: opts.userId, ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}), text: opts.text,
      }, Math.min(opts.timeoutMs, 900));
      return new Response("", { status: 200 });
    } catch (err) {
      console.warn("[dm-followup] postEphemeral_failed", err);
    }
  }
  if (opts.responseUrl && RESPONSE_URL_RE.test(opts.responseUrl.trim())) {
    await runtime.fetchImpl(opts.responseUrl.trim(), {
      method: "POST", redirect: "error", headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text: opts.text }),
      signal: AbortSignal.timeout(Math.min(opts.timeoutMs, 900)),
    }).catch((err) => console.warn("[dm-followup] response_url_failed", err));
  }
  return new Response("", { status: 200 });
}

async function fetchAuthorizedIssue(
  runtime: DmFollowupRuntime,
  multicaIssueId: string,
  timeoutMs: number,
) {
  if (!runtime.multica) return null;
  const raw = await getDutyIssue(runtime.multica, multicaIssueId, runtime.fetchImpl, AbortSignal.timeout(timeoutMs));
  if (!raw) return null;
  const identifier = typeof raw.identifier === "string" && FIN_IDENT_RE.test(raw.identifier.trim()) ? raw.identifier.trim() : "";
  return {
    id: multicaIssueId, identifier,
    summary: typeof raw.description === "string" ? extractIssueDescriptionSummary(raw.description) : "",
    title: typeof raw.title === "string" ? clipText(raw.title, 120) : "",
    status: typeof raw.status === "string" ? clipText(raw.status, 32) : "open",
  };
}

function parseButtonValue(raw: string | undefined): { mid: string; hintIdent: string } | null {
  if (!raw || raw.length > 512) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const mid = typeof parsed.mid === "string" ? parsed.mid.trim() : "";
    if (!MULTICA_ID_RE.test(mid)) return null;
    const rawId = typeof parsed.id === "string" ? parsed.id.trim().toUpperCase() : "";
    return { mid, hintIdent: FIN_IDENT_RE.test(rawId) ? rawId : "" };
  } catch {
    return null;
  }
}

async function readBody(request: Request): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > MAX_BODY_BYTES) throw new Error("body_too_large");
      parts.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).toString("utf8");
}

function verifyAnySecret(secrets: string[], headers: Headers, raw: string): boolean {
  const ts = headers.get("x-slack-request-timestamp") ?? undefined;
  const sig = headers.get("x-slack-signature") ?? undefined;
  return secrets.some((secret) => verifySlackSignature(raw, ts, sig, secret));
}

export async function handleDmFollowupPayload(
  payload: SlackActionPayload,
  runtime: DmFollowupRuntime,
  deadline = Date.now() + REQUEST_BUDGET_MS,
): Promise<Response> {
  const action = payload.actions?.[0];
  if (payload.type !== "block_actions" || !ACTION_ID_RE.test(action?.action_id ?? "")) {
    return Response.json({ error: "unsupported_action" }, { status: 400 });
  }
  const clickerId = payload.user?.id?.trim() ?? "";
  const teamId = payload.team?.id?.trim() ?? "";
  const channelId = payload.channel?.id?.trim() ?? "";
  const messageTs = payload.message?.ts?.trim() || payload.container?.message_ts?.trim() || "";
  const existingThreadTs = payload.message?.thread_ts?.trim() || payload.container?.thread_ts?.trim() || "";
  const sourceThreadTs = existingThreadTs || messageTs;
  if (!runtime.teamId || !SLACK_TEAM_ID_RE.test(runtime.teamId)) {
    return Response.json({ error: "dm_followup_not_configured" }, { status: 503 });
  }
  if (!teamId || teamId !== runtime.teamId) return Response.json({ error: "forbidden_team" }, { status: 403 });
  const notice = (text: string) => replyEphemeral(runtime, {
    channelId, userId: clickerId,
    ...(TS_RE.test(existingThreadTs) ? { threadTs: existingThreadTs } : {}),
    responseUrl: payload.response_url, text, timeoutMs: boundedMs(deadline, 400, 900),
  });

  if (!runtime.botToken || !runtime.store || !runtime.multica) return notice("⚠️ 私聊跟进功能暂未完成服务配置，请联系管理员。");
  const senderOk = SLACK_USER_ID_RE.test(clickerId) && !runtime.blockedSenderIds.has(clickerId) &&
    (runtime.allowAllSenders || runtime.allowedSenderIds.has(clickerId));
  if (!senderOk) return notice("⛔ 你暂不在 RIntern 私聊跟进白名单中，请联系管理员开通。");
  const channelOk = CHANNEL_ID_RE.test(channelId) && !runtime.blockedChannelIds.has(channelId) &&
    (runtime.allowAllChannels || runtime.allowedChannelIds.has(channelId));
  if (!channelOk) return notice("⛔ 当前频道未开启私聊跟进按钮。");
  const parsedVal = parseButtonValue(action?.value);
  if (!parsedVal) return notice("⚠️ 按钮载荷无效，请刷新 1 楼或直接打开 Multica 原单。");

  const { mid } = parsedVal;
  const cardKey = `dm_followup_card:${clickerId}:${mid}`;
  const lockKey = `dm_followup_lock:${clickerId}:${mid}`;
  const lockOwner = randomUUID();
  if (!(await runtime.store.setIfAbsent(lockKey, lockOwner, DM_LOCK_TTL_SECONDS))) {
    return notice("⏳ 正在为你打开私聊跟进卡，请稍候 2 秒不要重复点击。");
  }
  try {
    const existingRaw = await runtime.store.get(cardKey);
    if (existingRaw) {
      try {
        const ex = JSON.parse(existingRaw) as Partial<StoredCardReceipt> & { closed?: boolean };
        if (!ex.closed && ex.dmChannelId && DM_CHANNEL_ID_RE.test(ex.dmChannelId) && ex.dmMessageTs && TS_RE.test(ex.dmMessageTs) &&
            typeof ex.permalink === "string" && ex.permalink.startsWith(runtime.workspaceUrl + "/archives/")) {
          const bound = await lookupDmFollowupBinding(runtime.store, teamId, ex.dmChannelId, ex.dmMessageTs, clickerId);
          if (!bound || (bound.cardStatus !== "done" && bound.cardStatus !== "archived")) {
            return await notice(`💬 你私聊里已有 *${escapeMrkdwn(ex.identifier || parsedVal.hintIdent || "该单")}* 的跟进卡：<${ex.permalink}|点击直达私聊卡>`);
          }
        }
      } catch {
        // Ignore corrupted receipt and recreate.
      }
    }
    const issue = await fetchAuthorizedIssue(runtime, mid, boundedMs(deadline, 500, 1_000));
    if (!issue) return await notice("⚠️ 未找到对应的 FinTech 工单或无权访问，请核对原单链接。");
    const ident = issue.identifier || parsedVal.hintIdent || "FIN";

    let dmChannelId = "";
    try {
      const opened = await slackPost(runtime, "conversations.open", { users: clickerId, return_im: true }, boundedMs(deadline, 400, 900));
      const ch = opened.channel as { id?: string } | string | undefined;
      dmChannelId = typeof ch === "string" ? ch : typeof ch?.id === "string" ? ch.id : "";
    } catch (err) {
      if ((err instanceof Error ? err.message : String(err)).includes("missing_scope")) {
        return await notice("⚠️ RIntern 暂缺 `im:write` 权限，无法主动拉起私聊；请联系管理员在 Slack App 补齐并重装后重试。");
      }
      throw err;
    }
    if (!DM_CHANNEL_ID_RE.test(dmChannelId)) return await notice("⚠️ 无法打开与你的 RIntern 私聊窗口，请稍后重试。");

    const followers = await loadDmFollowers(runtime.store, mid);
    const sourcePermalink = CHANNEL_ID_RE.test(channelId) && TS_RE.test(messageTs)
      ? slackPermalink(runtime.workspaceUrl, channelId, messageTs, TS_RE.test(sourceThreadTs) ? sourceThreadTs : undefined)
      : undefined;
    const card = buildDmFollowupCard({
      multicaIssueId: issue.id,
      identifier: ident,
      title: issue.title,
      summary: issue.summary,
      cardStatus: "following",
      otherFollowers: followers.filter((u) => u !== clickerId),
      sourcePermalink,
    });
    const posted = await slackPost(
      runtime, "chat.postMessage",
      { channel: dmChannelId, text: card.text, blocks: card.blocks, unfurl_links: false, unfurl_media: false },
      boundedMs(deadline, 500, 1_000),
    );
    const dmMessageTs = typeof posted.ts === "string" ? posted.ts : "";
    if (!TS_RE.test(dmMessageTs)) return await notice("⚠️ 私聊卡已发送但未拿到消息时间戳，请在 RIntern 私聊中手动确认。");

    const dmPermalink = slackPermalink(runtime.workspaceUrl, dmChannelId, dmMessageTs);
    const nowIso = new Date().toISOString();
    const binding: DmFollowupBinding = {
      teamId, dmChannelId, dmMessageTs, clickerId, multicaIssueId: mid, identifier: ident,
      title: issue.title, status: issue.status, cardStatus: "following",
      ...(issue.summary ? { summary: issue.summary } : {}),
      ...(channelId ? { sourceChannelId: channelId } : {}),
      ...(TS_RE.test(sourceThreadTs) ? { sourceThreadTs } : {}),
      ...(TS_RE.test(messageTs) ? { sourceMessageTs: messageTs } : {}),
      ...(sourcePermalink ? { sourcePermalink } : {}),
      createdAt: nowIso,
    };
    const receipt: StoredCardReceipt = { dmChannelId, dmMessageTs, permalink: dmPermalink, identifier: ident, createdAt: nowIso };
    try {
      // Persist DM thread binding BEFORE card receipt so a partial write can never create an unbound orphan receipt.
      await runtime.store.set(dmFollowupThreadKey(teamId, dmChannelId, dmMessageTs), JSON.stringify(binding), DM_THREAD_TTL_SECONDS);
    } catch (bindErr) {
      console.error("[dm-followup] binding_persist_failed", bindErr);
      return await notice("⚠️ 私聊卡已发出但上下文绑定写入失败，请稍后重新点击按钮或直接打开 Multica 原单，勿在该卡片下直接回复。");
    }
    await Promise.allSettled([
      runtime.store.set(cardKey, JSON.stringify(receipt), DM_CARD_TTL_SECONDS).catch((err) => console.warn("[dm-followup] receipt_persist_failed", err)),
      runtime.store.set(`dm_followup_followers:${mid}`, JSON.stringify([...new Set([...followers, clickerId])].slice(-20)), DM_CARD_TTL_SECONDS)
        .catch((err) => console.warn("[dm-followup] followers_persist_failed", err)),
    ]);
    const [ack] = await Promise.all([
      notice(`✅ 已在你的 RIntern 私聊中打开 *${escapeMrkdwn(ident)}* 跟进卡：<${dmPermalink}|点击直达私聊卡>`),
      enqueueDmCardEnrich(runtime, binding, deadline),
    ]);
    return ack;
  } catch (err) {
    console.error("[dm-followup] failed", err);
    return await notice("⚠️ 打开私聊跟进卡失败，请稍后重试或直接打开 Multica 原单。");
  } finally {
    await runtime.store.releaseIfOwner(lockKey, lockOwner).catch(() => {});
  }
}

export async function routeDmFollowupInteractivity(
  request: Request,
  fallback: (req: Request) => Promise<Response>,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  storeOverride?: ThreadStore,
): Promise<Response> {
  if (request.method !== "POST") return fallback(request);
  const deadline = Date.now() + REQUEST_BUDGET_MS;
  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return Response.json({ error: "body_too_large" }, { status: 413 });
  }
  const replay = () => new Request(request.url, { method: request.method, headers: request.headers, body: raw });
  const payloadRaw = new URLSearchParams(raw).get("payload");
  if (!payloadRaw) return fallback(replay());
  let payload: SlackActionPayload;
  try {
    payload = JSON.parse(payloadRaw) as SlackActionPayload;
  } catch {
    return fallback(replay());
  }
  const actionId = payload.type === "block_actions" ? payload.actions?.[0]?.action_id ?? "" : "";
  const isDmOpen = actionId.startsWith(`${DM_FOLLOWUP_ACTION_PREFIX}:`);
  const isDmCard = actionId.startsWith(`${DM_CARD_ACTION_PREFIX}:`);
  if (!isDmOpen && !isDmCard) return fallback(replay());
  const runtime = loadDmFollowupRuntime(env, fetchImpl, storeOverride);
  if (runtime.signingSecrets.length === 0) return Response.json({ error: "dm_followup_not_configured" }, { status: 500 });
  if (!verifyAnySecret(runtime.signingSecrets, request.headers, raw)) return Response.json({ error: "invalid_slack_signature" }, { status: 401 });
  if (isDmCard) {
    return handleDmCardAction(
      payload, runtime,
      (tid, ch, ts, uid) => readDmFollowupSnapshot(runtime.store!, tid, ch, ts, uid),
      dmFollowupThreadKey,
      (mid) => loadDmFollowers(runtime.store!, mid),
    );
  }
  return handleDmFollowupPayload(payload, runtime, deadline);
}
