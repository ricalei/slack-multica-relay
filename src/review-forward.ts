import { randomUUID } from "node:crypto";
import { parseDigestModalMeta, refreshDigestModal, type DigestModalMeta } from "./digest-modal-view.js";
import { applyEphemeralPanelUpdate, parsePanelActionBlockId } from "./digest-panel-store.js";
import { verifySlackSignature } from "./signature.js";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";
import {
  buildBatchReviewForwardMessage, buildReviewForwardMessage, DEFAULT_BACKEND_SUBTEAM_HANDLE,
  DEFAULT_BACKEND_SUBTEAM_ID, markActionButtonForwarded, markButtonForwardedWithLabel,
  parseReviewForwardBatch, resolveReviewSubteam, REVIEW_FORWARD_ACTION_PREFIX, REVIEW_FORWARD_DONE_PREFIX,
  sanitizeHttpsUrl, type ReviewForwardButtonValue, type ReviewForwardPrItem,
} from "./review-forward-format.js";

export {
  buildBatchReviewForwardMessage,
  buildReviewForwardMessage,
  markActionButtonForwarded,
  REVIEW_FORWARD_ACTION_PREFIX,
  REVIEW_FORWARD_DONE_PREFIX,
  type ReviewForwardButtonValue,
};

const DEFAULT_CHANNEL_ID = "C09QB3843DG";
const DEFAULT_SUBTEAM_ID = "S072KGYD1AB";
const DEFAULT_SUBTEAM_HANDLE = "fintech-front-end";
const DEFAULT_WORKSPACE_URL = "https://moegoworkspace.slack.com";
const DEFAULT_SENTRY_ORG = "moego-ey";
const DEDUP_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_BODY_BYTES = 256 * 1024;
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/u;
const CHANNEL_ID_RE = /^[CG][A-Z0-9]+$/u;
const ORG_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const RESPONSE_URL_RE = /^https:\/\/hooks\.slack\.com\/actions\/[\w-]+\/[\w-]+\/[\w-]+$/u;

export interface ReviewForwardRuntime {
  signingSecrets: string[];
  botToken: string;
  teamId?: string;
  allowedSenderIds?: Set<string>;
  blockedSenderIds?: Set<string>;
  allowedChannelIds?: Set<string>;
  sentryOrg?: string;
  targetChannelId: string;
  subteamId: string;
  subteamHandle: string;
  backendSubteamId?: string;
  backendSubteamHandle?: string;
  workspaceUrl: string;
  store?: ThreadStore;
  fetchImpl: typeof fetch;
}

interface SlackBlockActionPayload {
  type?: string;
  team?: { id?: string };
  user?: { id?: string; username?: string; name?: string };
  channel?: { id?: string };
  response_url?: string;
  container?: { is_ephemeral?: boolean; thread_ts?: string; message_ts?: string };
  message?: {
    ts?: string;
    thread_ts?: string;
    text?: string;
    blocks?: unknown[];
  };
  view?: { id?: string; callback_id?: string; private_metadata?: string };
  actions?: Array<{
    action_id?: string;
    block_id?: string;
    value?: string;
  }>;
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const v of values) {
    const trimmed = (v ?? "").trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}

function parseExplicitUserIds(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((s) => s.trim()).filter((p) => SLACK_USER_ID_RE.test(p)));
}

function parseAllowedSenders(env: Record<string, string | undefined>): Set<string> {
  for (const candidate of [
    env.REVIEW_FORWARD_ALLOWED_SENDER_IDS,
    env.SLACK_PROGRESS_ALLOWED_SENDER_IDS,
    env.SLACK_BUG_ALLOWED_SENDER_IDS,
    env.RELAY_OWNER_SLACK_USER_ID,
  ]) {
    const parsed = parseExplicitUserIds(candidate);
    if (parsed.size > 0) return parsed;
  }
  return new Set<string>();
}

export function loadReviewForwardRuntime(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  storeOverride?: ThreadStore,
): ReviewForwardRuntime {
  const signingSecrets = [
    ...new Set(
      [
        env.SLACK_INTERN_SIGNING_SECRET,
        env.SLACK_RICA_INTERN_SIGNING_SECRET,
        env.SLACK_PROGRESS_SIGNING_SECRET,
      ]
        .map((s) => (s ?? "").trim())
        .filter((s) => s.length > 0),
    ),
  ];

  const botToken = firstNonEmpty(
    env.SLACK_INTERN_BOT_TOKEN,
    env.SLACK_RICA_INTERN_BOT_TOKEN,
    env.SLACK_PROGRESS_BOT_TOKEN,
  );
  const rawChannels = firstNonEmpty(env.REVIEW_FORWARD_ALLOWED_CHANNEL_IDS, env.SENTRY_ACTION_ALLOWED_CHANNEL_IDS);
  const allowedChannelIds = rawChannels
    ? new Set(rawChannels.split(",").map((c) => c.trim()).filter((c) => CHANNEL_ID_RE.test(c)))
    : undefined;
  const rawOrg = firstNonEmpty(env.SENTRY_ORG, DEFAULT_SENTRY_ORG);
  const kvUrl = (env.KV_REST_API_URL ?? "").trim();
  const kvToken = (env.KV_REST_API_TOKEN ?? "").trim();
  const store =
    storeOverride ??
    (kvUrl && kvToken ? new UpstashThreadStore(kvUrl, kvToken, fetchImpl) : undefined);

  return {
    signingSecrets,
    botToken,
    teamId: (env.SLACK_TEAM_ID ?? "").trim() || undefined,
    allowedSenderIds: parseAllowedSenders(env),
    blockedSenderIds: parseExplicitUserIds(env.SLACK_BLOCKED_SENDER_IDS),
    allowedChannelIds,
    sentryOrg: ORG_SLUG_RE.test(rawOrg) ? rawOrg : DEFAULT_SENTRY_ORG,
    targetChannelId: firstNonEmpty(env.REVIEW_FORWARD_CHANNEL_ID, DEFAULT_CHANNEL_ID),
    subteamId: firstNonEmpty(env.REVIEW_FORWARD_SUBTEAM_ID, DEFAULT_SUBTEAM_ID),
    subteamHandle: firstNonEmpty(env.REVIEW_FORWARD_SUBTEAM_HANDLE, DEFAULT_SUBTEAM_HANDLE),
    backendSubteamId: firstNonEmpty(env.REVIEW_FORWARD_BACKEND_SUBTEAM_ID, DEFAULT_BACKEND_SUBTEAM_ID),
    backendSubteamHandle: firstNonEmpty(env.REVIEW_FORWARD_BACKEND_SUBTEAM_HANDLE, DEFAULT_BACKEND_SUBTEAM_HANDLE),
    workspaceUrl: firstNonEmpty(env.SLACK_WORKSPACE_URL, DEFAULT_WORKSPACE_URL).replace(/\/+$/, ""),
    store,
    fetchImpl,
  };
}

async function slackApi(
  runtime: ReviewForwardRuntime,
  method: string,
  body: Record<string, unknown>,
  timeoutMs = 2_500,
): Promise<Record<string, unknown>> {
  const read = method.startsWith("conversations.");
  const url = new URL(`https://slack.com/api/${method}`);
  if (read) url.search = new URLSearchParams(body as Record<string, string>).toString();
  const resp = await runtime.fetchImpl(url.toString(), {
    method: read ? "GET" : "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${runtime.botToken}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: read ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`slack_${method}_http_${resp.status}`);
  const data = (await resp.json()) as Record<string, unknown>;
  if (!data.ok) throw new Error(`slack_${method}_error:${String(data.error ?? "unknown")}`);
  return data;
}

async function sendNotice(
  runtime: ReviewForwardRuntime,
  responseUrl: string | undefined,
  text: string,
  modalCtx?: DigestModalMeta | null,
  threadCtx?: { channelId?: string; userId?: string; threadTs?: string; direct?: boolean },
): Promise<void> {
  if (!modalCtx && threadCtx?.channelId && threadCtx.userId && (threadCtx.threadTs || threadCtx.direct)) {
    try {
      await slackApi(
        runtime,
        "chat.postEphemeral",
        {
          channel: threadCtx.channelId,
          user: threadCtx.userId,
          thread_ts: threadCtx.threadTs,
          text,
        },
        1_000,
      );
      return;
    } catch (err) {
      console.warn("[review-forward] threaded_ephemeral_failed", err);
    }
  }
  const trimmedUrl = (responseUrl ?? "").trim();
  const safeUrl = RESPONSE_URL_RE.test(trimmedUrl) ? sanitizeHttpsUrl(trimmedUrl, (h) => h === "hooks.slack.com") : "";
  if (safeUrl) {
    await runtime.fetchImpl(safeUrl, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
      signal: AbortSignal.timeout(2_000),
    }).then((response) => {
      if (!response.ok) console.warn("[review-forward] ephemeral_http_failed", response.status);
    }).catch((err) => console.warn("[review-forward] ephemeral_failed", err));
    return;
  }
  if (modalCtx) {
    await refreshDigestModal({
      store: runtime.store,
      botToken: runtime.botToken,
      fetchImpl: runtime.fetchImpl,
      meta: modalCtx,
      sentryOrg: runtime.sentryOrg,
      notice: `ℹ️ ${text}`,
      timeoutMs: 2_000,
    }).catch((err) => console.warn("[review-forward] modal_notice_failed", err));
  }
}

async function updateForwardButton(
  runtime: ReviewForwardRuntime, channel: string, ts: string, threadTs: string | undefined,
  transform: (blocks: unknown[] | undefined) => unknown[] | undefined, fallback: string,
): Promise<void> {
  // Posting to the review channel can outlast a board refresh or another PR click.
  const key = `review_forward_message:${channel}:${ts}`;
  const owner = randomUUID();
  if (!(await runtime.store!.setIfAbsent(key, owner, 7))) throw new Error("message_update_busy");
  try {
    const reply = threadTs && threadTs !== ts;
    const result = await slackApi(runtime, reply ? "conversations.replies" : "conversations.history", {
      channel, latest: ts, inclusive: "true", limit: "2", ...(reply ? { ts: threadTs, oldest: ts } : {}),
    }, 1_500);
    const messages = result.messages as Array<{ ts?: string; text?: string; blocks?: unknown[] }> | undefined;
    const current = messages?.find((m) => m.ts === ts);
    if (!current) throw new Error("source_message_not_found");
    const blocks = transform(current.blocks);
    if (blocks) await slackApi(runtime, "chat.update", { channel, ts, text: current.text ?? fallback, blocks });
  } finally {
    await runtime.store!.releaseIfOwner(key, owner);
  }
}

export async function acceptSlackInteractivity(
  request: Request,
  runtime: ReviewForwardRuntime = loadReviewForwardRuntime(),
): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  if (runtime.signingSecrets.length === 0 || !runtime.botToken || !runtime.store || !runtime.teamId) {
    return Response.json({ error: "interactivity_not_configured" }, { status: 503 });
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const timestamp = request.headers.get("x-slack-request-timestamp") ?? undefined;
  const signature = request.headers.get("x-slack-signature") ?? undefined;
  if (!runtime.signingSecrets.some((secret) => verifySlackSignature(rawBody, timestamp, signature, secret))) {
    return Response.json({ error: "invalid_signature" }, { status: 401 });
  }

  const rawPayload = new URLSearchParams(rawBody).get("payload");
  if (!rawPayload) return Response.json({ error: "missing_payload" }, { status: 400 });

  let payload: SlackBlockActionPayload;
  try {
    payload = JSON.parse(rawPayload) as SlackBlockActionPayload;
  } catch {
    return Response.json({ error: "invalid_payload_json" }, { status: 400 });
  }

  if (payload.team?.id !== runtime.teamId) {
    return Response.json({ error: "team_mismatch" }, { status: 403 });
  }
  if (payload.type !== "block_actions" || !Array.isArray(payload.actions) || payload.actions.length === 0) {
    return new Response("", { status: 200 });
  }

  const modalCtx = parseDigestModalMeta(payload.view);
  const action = payload.actions[0]!;
  const actionId = action.action_id ?? "";
  const isDone = actionId.startsWith(REVIEW_FORWARD_DONE_PREFIX);
  if (!isDone && !actionId.startsWith(REVIEW_FORWARD_ACTION_PREFIX)) {
    return new Response("", { status: 200 });
  }

  const clickerId = payload.user?.id;
  const sourceChannelId = payload.channel?.id || modalCtx?.channelId;
  const panelCtx = parsePanelActionBlockId(action?.block_id);
  const noticeThreadTs = payload.message?.thread_ts || payload.container?.thread_ts;
  const noticeCtx = { channelId: sourceChannelId, userId: clickerId, threadTs: noticeThreadTs };
  if (
    (runtime.allowedSenderIds && (!clickerId || !runtime.allowedSenderIds.has(clickerId))) ||
    (clickerId && runtime.blockedSenderIds?.has(clickerId))
  ) {
    await sendNotice(runtime, payload.response_url, "无权执行转发操作，请联系 FinTech 值守管理员。", undefined, noticeCtx);
    return new Response("", { status: 200 });
  }
  if (runtime.allowedChannelIds && (!sourceChannelId || !runtime.allowedChannelIds.has(sourceChannelId))) {
    await sendNotice(runtime, payload.response_url, "当前频道未开启转发 PR 权限。", modalCtx, noticeCtx);
    return new Response("", { status: 200 });
  }
  if (isDone) {
    await sendNotice(runtime, payload.response_url, "该 PR 已转发至 #fintech-eng，无需重复发送。", modalCtx, noticeCtx);
    return new Response("", { status: 200 });
  }

  const batch = parseReviewForwardBatch(action.value);
  if (!batch) {
    await sendNotice(runtime, payload.response_url, "仅支持转发 MoeGolibrary 仓库的合法 PR 及受支持的评审组。", modalCtx, noticeCtx);
    return new Response("", { status: 200 });
  }

  // Acquire per-PR dedup locks in parallel (scoped per non-default review group so FE/BE forwards never collide).
  const dedupPrefix = batch.review_group && batch.review_group !== "fintech-front-end"
    ? `review_forward:${batch.review_group}:`
    : "review_forward:";
  const lockOwner = `${clickerId ?? "user"}:${randomUUID()}`;
  const acquiredLocks: Array<{ key: string; pr: ReviewForwardPrItem }> = [];
  const skippedPrs: ReviewForwardPrItem[] = [];
  const settled = await Promise.allSettled(
    batch.prs.map(async (pr) => {
      const key = `${dedupPrefix}${pr.pr_url}`;
      const ok = await runtime.store!.setIfAbsent(key, lockOwner, DEDUP_TTL_SECONDS);
      return { key, pr, ok };
    }),
  );
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) {
    console.warn("[review-forward] dedup_store_failed", failed.reason);
    await Promise.allSettled(
      batch.prs.map((pr) => runtime.store!.releaseIfOwner(`${dedupPrefix}${pr.pr_url}`, lockOwner)),
    );
    await sendNotice(runtime, payload.response_url, "去重存储暂时不可用，请稍后重试。", modalCtx, noticeCtx);
    return new Response("", { status: 200 });
  }
  for (const s of settled) {
    if (s.status === "fulfilled") {
      if (s.value.ok) acquiredLocks.push({ key: s.value.key, pr: s.value.pr });
      else skippedPrs.push(s.value.pr);
    }
  }

  const isBatchAction = batch.prs.length > 1;
  const doneLabel = isBatchAction ? `✅ 已转发 ${batch.prs.length} 个 PR` : `✅ 已转发 PR #${batch.prs[0]!.pr_num}`;
  const prKeySet = new Set(batch.prs.map((p) => `${p.pr_repo}:${p.pr_num}`));

  if (acquiredLocks.length === 0) {
    const label = batch.prs.length === 1 ? `PR #${batch.prs[0]!.pr_num}` : `这 ${batch.prs.length} 个 PR`;
    if (modalCtx && !payload.response_url) {
      await refreshDigestModal({
        store: runtime.store,
        botToken: runtime.botToken,
        fetchImpl: runtime.fetchImpl,
        meta: modalCtx,
        sentryOrg: runtime.sentryOrg,
        notice: `ℹ️ ${label} 已转发至 #fintech-eng，无需重复发送。`,
        updater: (it) => {
          if (!it.prs.some((p) => prKeySet.has(`${p.repo}:${p.num}`))) return false;
          it.prDoneText = doneLabel;
          return true;
        },
      }).catch((err) => console.warn("[review-forward] modal_dedup_update_failed", err));
    } else {
      await sendNotice(runtime, payload.response_url, `${label} 已转发至 #fintech-eng，无需重复发送。`, modalCtx, noticeCtx);
    }
    return new Response("", { status: 200 });
  }

  const targetGroup = resolveReviewSubteam(runtime, batch.review_group);
  const toForward = acquiredLocks.map(({ pr }) => pr);
  const built = buildBatchReviewForwardMessage(
    { ...batch, prs: toForward },
    { subteamId: targetGroup.subteamId, subteamHandle: targetGroup.subteamHandle, clickerUserId: clickerId },
  );

  let postedTs = "";
  try {
    const sent = await slackApi(runtime, "chat.postMessage", {
      channel: runtime.targetChannelId,
      text: built.text,
      blocks: built.blocks,
      unfurl_links: false,
      unfurl_media: false,
    });
    postedTs = String(sent.ts ?? "");
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "";
    if (errMsg.startsWith("slack_chat.postMessage_error:") || /^slack_chat\.postMessage_http_4\d\d$/.test(errMsg)) {
      await Promise.allSettled(acquiredLocks.map(({ key }) => runtime.store!.releaseIfOwner(key, lockOwner)));
    }
    await sendNotice(
      runtime,
      payload.response_url,
      `转发失败（${err instanceof Error ? err.message : "unknown"}），请稍后重试。`,
      modalCtx,
      noticeCtx,
    );
    return new Response("", { status: 200 });
  }

  const permalink = postedTs
    ? `${runtime.workspaceUrl}/archives/${runtime.targetChannelId}/p${postedTs.replace(".", "")}`
    : "";
  const isEphemeral = Boolean(payload.container?.is_ephemeral);
  const sourceMessageTs = payload.message?.ts ?? payload.container?.message_ts;
  const sourceThreadTs =
    modalCtx?.receiptThreadTs ||
    panelCtx?.receiptThreadTs ||
    payload.container?.thread_ts ||
    payload.message?.thread_ts ||
    (isEphemeral ? undefined : sourceMessageTs);
  const transformBlocks = (blocks: unknown[] | undefined): unknown[] | undefined =>
    isBatchAction
      ? markButtonForwardedWithLabel(
          blocks,
          actionId,
          doneLabel,
          actionId.slice(REVIEW_FORWARD_ACTION_PREFIX.length + 1) || `batch:${batch.prs.length}`,
        )
      : markActionButtonForwarded(blocks, actionId, batch.prs[0]!.pr_num, batch.prs[0]!.pr_repo);

  const who = clickerId ? `<@${clickerId}> ` : "";
  const linkPart = permalink ? `（<${permalink}|直达消息>）` : "";
  const prLinks = toForward.map((p) => `<${p.pr_url}|PR #${p.pr_num}>`).join("、");
  const skipNote = skippedPrs.length > 0 ? `（另跳过 ${skippedPrs.length} 个已转发 PR）` : "";
  const receiptText = `✅ ${who}已将 ${prLinks} 转发至 <#${runtime.targetChannelId}> 请 \`@${targetGroup.subteamHandle}\` Review${skipNote}${linkPart}`;

  const followups: Array<Promise<unknown>> = [];
  if ((modalCtx || isEphemeral) && sourceChannelId && sourceThreadTs) {
    followups.push(
      slackApi(runtime, "chat.postMessage", {
        channel: sourceChannelId,
        thread_ts: sourceThreadTs,
        text: receiptText,
        unfurl_links: false,
        unfurl_media: false,
      }).catch((err) => console.warn("[review-forward] receipt_failed", err)),
    );
  }
  const fallbackUpdateText = isBatchAction
    ? `已转发 ${batch.prs.length} 个 PR`
    : `PR #${batch.prs[0]!.pr_num} 已转发`;
  if (modalCtx) {
    followups.push(
      refreshDigestModal({
        store: runtime.store,
        botToken: runtime.botToken,
        fetchImpl: runtime.fetchImpl,
        meta: modalCtx,
        sentryOrg: runtime.sentryOrg,
        notice: receiptText,
        updater: (it) => {
          if (!it.prs.some((p) => prKeySet.has(`${p.repo}:${p.num}`))) return false;
          it.prDoneText = doneLabel;
          return true;
        },
      }).catch((err) => console.warn("[review-forward] modal_update_failed", err)),
    );
  } else if (isEphemeral) {
    followups.push(
      applyEphemeralPanelUpdate({
        store: runtime.store,
        fetchImpl: runtime.fetchImpl,
        responseUrl: payload.response_url,
        blockId: action?.block_id,
        messageBlocks: payload.message?.blocks,
        transform: transformBlocks,
        fallbackText: payload.message?.text ?? fallbackUpdateText,
      }).catch((err) => console.warn("[review-forward] ephemeral_update_failed", err)),
    );
  } else {
    const privateReceipt = `✅ ${prLinks} 已转发至 <#${runtime.targetChannelId}> 请 \`@${targetGroup.subteamHandle}\` Review${skipNote}${linkPart}`;
    followups.push(sendNotice(runtime, payload.response_url, privateReceipt, undefined, { ...noticeCtx, direct: true }));
    if (sourceChannelId && sourceMessageTs && transformBlocks(payload.message?.blocks)) {
      followups.push(
        updateForwardButton(runtime, sourceChannelId, sourceMessageTs, noticeThreadTs, transformBlocks, fallbackUpdateText)
          .catch((err) => console.warn("[review-forward] chat_update_failed", err)),
      );
    }
  }
  await Promise.allSettled(followups);
  return new Response("", { status: 200 });
}
