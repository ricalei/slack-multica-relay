import { randomUUID } from "node:crypto";
import { parseDigestModalMeta, refreshDigestModal, type DigestModalMeta } from "./digest-modal-view.js";
import { applyEphemeralPanelUpdate, parsePanelActionBlockId } from "./digest-panel-store.js";
import { verifySlackSignature } from "./signature.js";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";
import {
  extractIssueOrg, matchesSentryTargetState, OP_SPECS, sanitizeBaseUrl, sanitizeSentryPermalink,
  SENTRY_ACTION_DONE_PREFIX, SENTRY_ACTION_PREFIX, SentryApiError, sentryIssueRequest,
  type SentryActionOp, type SentryIssueData,
} from "./sentry-api.js";

export { extractIssueOrg, matchesSentryTargetState, SENTRY_ACTION_DONE_PREFIX, SENTRY_ACTION_PREFIX, type SentryActionOp } from "./sentry-api.js";

const DEFAULT_SENTRY_BASE_URL = "https://sentry.io";
const DEFAULT_SENTRY_ORG = "moego-ey";
const DEFAULT_ALLOWED_PROJECTS = ["boarding-desktop", "business-mobile", "client-web", "online-booking-client-web"];
const DEFAULT_SENTRY_DUTY_PROJECT_ID = "76b3be44-d4c9-49bc-8ea6-93cee13fd4fd";
const MAX_BODY_BYTES = 256 * 1024;
const REQUEST_BUDGET_MS = 2_900;
const LOCK_TTL_SECONDS = 30;
const DONE_TTL_SECONDS = 24 * 60 * 60;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/u;
const ACTION_ID_RE = /^fintech_sentry_action:([1-9][0-9]{0,19})$/;
const MULTICA_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
const FIN_IDENT_RE = /^FIN-[1-9][0-9]{0,7}$/;
const RESPONSE_URL_RE = /^https:\/\/hooks\.slack\.com\/actions\/[\w-]+\/[\w-]+\/[\w-]+$/u;

export interface MulticaSyncConfig {
  apiBaseUrl: string;
  apiToken: string;
  workspaceId: string;
  projectId: string;
}

export interface SentryActionRuntime {
  signingSecrets: string[];
  botToken: string;
  sentryBaseUrl: string;
  sentryToken: string;
  sentryOrg: string;
  allowedProjects: Set<string>;
  teamId?: string;
  allowedSenderIds: Set<string>;
  blockedSenderIds: Set<string>;
  allowedChannelIds?: Set<string>;
  multica?: MulticaSyncConfig;
  store?: ThreadStore;
  fetchImpl: typeof fetch;
}

interface SlackSelectPayload {
  type?: string;
  team?: { id?: string };
  user?: { id?: string };
  channel?: { id?: string };
  response_url?: string;
  container?: { is_ephemeral?: boolean; thread_ts?: string; message_ts?: string };
  message?: { ts?: string; thread_ts?: string; text?: string; blocks?: unknown[] };
  view?: { id?: string; callback_id?: string; private_metadata?: string };
  actions?: Array<{
    type?: string;
    action_id?: string;
    block_id?: string;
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
  return new Set(
    (raw ?? "").split(",").map((s) => s.trim()).filter((p) => SLACK_USER_ID_RE.test(p)),
  );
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

export function escapeSlackMrkdwn(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function boundedMs(deadline: number, minMs: number, maxMs: number): number {
  return Math.max(minMs, Math.min(maxMs, deadline - Date.now()));
}

export function loadSentryActionRuntime(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  storeOverride?: ThreadStore,
): SentryActionRuntime {
  const signingSecrets = [
    ...new Set(
      [env.SLACK_INTERN_SIGNING_SECRET, env.SLACK_RICA_INTERN_SIGNING_SECRET, env.SLACK_PROGRESS_SIGNING_SECRET]
        .map((s) => (s ?? "").trim())
        .filter(Boolean),
    ),
  ];
  const botToken = firstNonEmpty(env.SLACK_INTERN_BOT_TOKEN, env.SLACK_RICA_INTERN_BOT_TOKEN, env.SLACK_PROGRESS_BOT_TOKEN);
  const sentryBaseUrl =
    sanitizeBaseUrl(
      firstNonEmpty(env.SENTRY_BASE_URL, DEFAULT_SENTRY_BASE_URL),
      (h) => h === "sentry.io" || h.endsWith(".sentry.io"),
    ) ?? "";
  const rawOrg = firstNonEmpty(env.SENTRY_ORG, DEFAULT_SENTRY_ORG);
  const rawProjects = firstNonEmpty(env.SENTRY_ALLOWED_PROJECTS);
  const allowedProjects = new Set(
    (rawProjects ? rawProjects.split(",") : DEFAULT_ALLOWED_PROJECTS)
      .map((p) => p.trim().toLowerCase())
      .filter((p) => SLUG_RE.test(p)),
  );
  const rawChannels = firstNonEmpty(env.SENTRY_ACTION_ALLOWED_CHANNEL_IDS,
    env.SLACK_PROGRESS_CHANNEL_ID, env.SLACK_ALLOWED_CHANNEL_IDS);
  const allowedChannelIds = new Set(rawChannels.split(",").map((c) => c.trim()).filter((c) => /^[CG][A-Z0-9]+$/u.test(c)));
  const multicaBase = sanitizeBaseUrl(env.MULTICA_API_BASE_URL, () => true);
  const multicaToken = firstNonEmpty(env.MULTICA_API_TOKEN);
  const multicaWorkspaceId = firstNonEmpty(env.MULTICA_PROGRESS_WORKSPACE_ID, env.MULTICA_WORKSPACE_ID);
  const multicaProjectId = firstNonEmpty(env.SENTRY_DUTY_MULTICA_PROJECT_ID, DEFAULT_SENTRY_DUTY_PROJECT_ID);
  const kvUrl = (env.KV_REST_API_URL ?? "").trim();
  const kvToken = (env.KV_REST_API_TOKEN ?? "").trim();

  return {
    signingSecrets,
    botToken,
    sentryBaseUrl,
    sentryToken: firstNonEmpty(env.SENTRY_AUTH_TOKEN),
    sentryOrg: SLUG_RE.test(rawOrg) ? rawOrg : "",
    allowedProjects,
    teamId: (env.SLACK_TEAM_ID ?? "").trim() || undefined,
    allowedSenderIds: resolveAllowedSenderIds(env),
    blockedSenderIds: parseExplicitUserIds(env.SLACK_BLOCKED_SENDER_IDS),
    allowedChannelIds,
    multica:
      multicaBase && multicaToken && multicaWorkspaceId && multicaProjectId
        ? { apiBaseUrl: multicaBase, apiToken: multicaToken, workspaceId: multicaWorkspaceId, projectId: multicaProjectId }
        : undefined,
    store: storeOverride ?? (kvUrl && kvToken ? new UpstashThreadStore(kvUrl, kvToken, fetchImpl) : undefined),
    fetchImpl,
  };
}

export function replaceSentrySelectWithDone(
  blocks: unknown[] | undefined,
  actionId: string,
  sentryId: string,
  op: SentryActionOp,
): unknown[] | undefined {
  if (!Array.isArray(blocks) || blocks.length === 0) return undefined;
  let changed = false;
  const doneButton = {
    type: "button",
    action_id: `${SENTRY_ACTION_DONE_PREFIX}:${sentryId}`,
    text: { type: "plain_text", text: OP_SPECS[op].doneButtonText, emoji: true },
    value: `${op}|${sentryId}`,
  };
  const updated = blocks.map((block) => {
    if (!block || typeof block !== "object") return block;
    const b = block as Record<string, unknown>;
    if (b.type === "section" && b.accessory && typeof b.accessory === "object") {
      if ((b.accessory as Record<string, unknown>).action_id === actionId) {
        changed = true;
        return { ...b, accessory: doneButton };
      }
      return block;
    }
    if (b.type === "actions" && Array.isArray(b.elements)) {
      const next = (b.elements as unknown[]).map((el) => {
        if (!el || typeof el !== "object" || (el as Record<string, unknown>).action_id !== actionId) return el;
        changed = true;
        return doneButton;
      });
      return { ...b, elements: next };
    }
    return block;
  });
  return changed ? updated : undefined;
}

export async function slackApi(
  runtime: SentryActionRuntime,
  method: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<void> {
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
}

async function replyNotice(
  runtime: SentryActionRuntime,
  responseUrl: string | undefined,
  text: string,
  modalCtx?: DigestModalMeta | null,
  threadCtx?: { channelId?: string; userId?: string; threadTs?: string },
  timeoutMs = 1_500,
): Promise<Response> {
  if (!modalCtx && threadCtx?.channelId && threadCtx.userId && threadCtx.threadTs) {
    try {
      await slackApi(runtime, "chat.postEphemeral", {
        channel: threadCtx.channelId, user: threadCtx.userId, thread_ts: threadCtx.threadTs, text,
      }, Math.min(timeoutMs, 1_000));
      return new Response("", { status: 200 });
    } catch (err) {
      console.warn("[sentry-action] threaded_ephemeral_failed", err);
    }
  }
  if (typeof responseUrl === "string" && RESPONSE_URL_RE.test(responseUrl.trim())) {
    await runtime.fetchImpl(responseUrl.trim(), {
      method: "POST", redirect: "error", headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((err) => console.warn("[sentry-action] ephemeral_failed", err));
  } else if (modalCtx) {
    await refreshDigestModal({
      store: runtime.store, botToken: runtime.botToken, fetchImpl: runtime.fetchImpl,
      meta: modalCtx, sentryOrg: runtime.sentryOrg, notice: `ℹ️ ${text}`, timeoutMs,
    }).catch((err) => console.warn("[sentry-action] modal_notice_failed", err));
  }
  return new Response("", { status: 200 });
}

export async function syncMulticaClosed(
  runtime: SentryActionRuntime,
  opts: { multicaIssueId: string; clickerId: string; op: SentryActionOp; timeoutMs: number; reportFailure?: boolean },
): Promise<"unconfigured" | "already_claimed" | "already_closed" | "synced"> {
  const { multica: cfg, store } = runtime;
  if (!cfg || !opts.multicaIssueId || !store) return "unconfigured";
  const syncKey = `sentry_multica_synced:${opts.multicaIssueId}`;
  const syncOwner = `${opts.clickerId}:${randomUUID()}`;
  const acquired = await store.setIfAbsent(syncKey, syncOwner, DONE_TTL_SECONDS).catch((err) => {
    if (opts.reportFailure) throw err;
    return false;
  });
  if (!acquired) return "already_claimed";
  const headers = {
    authorization: `Bearer ${cfg.apiToken}`,
    "content-type": "application/json",
    "x-workspace-id": cfg.workspaceId,
  };
  const url = `${cfg.apiBaseUrl}/api/issues/${encodeURIComponent(opts.multicaIssueId)}`;
  const request = (method: "GET" | "PUT", body?: string) => runtime.fetchImpl(url, {
    method, redirect: "error", headers, body, signal: AbortSignal.timeout(opts.timeoutMs),
  });
  const release = () => store.releaseIfOwner(syncKey, syncOwner, Math.min(400, opts.timeoutMs)).catch(() => {});
  try {
    const check = await request("GET");
    if (!check.ok) throw new Error(`multica_get_http_${check.status}`);
    const issue = (await check.json()) as { id?: string; workspace_id?: string; project_id?: string; status?: string };
    if (issue.id !== opts.multicaIssueId || issue.workspace_id !== cfg.workspaceId || issue.project_id !== cfg.projectId)
      throw new Error("multica_issue_scope_mismatch");
    if (issue.status === "done" || issue.status === "cancelled") return "already_closed";
  } catch (err) {
    await release();
    throw err;
  }
  // Close via status PUT with suppress_run=true (never comment on an open agent-assigned issue).
  const putResp = await request("PUT", JSON.stringify({ status: OP_SPECS[opts.op].multicaStatus, suppress_run: true }));
  if (!putResp.ok) {
    await release();
    throw new Error(`multica_put_http_${putResp.status}`);
  }
  return "synced";
}

export async function routeSentryActionInteractivity(
  request: Request,
  fallback: (req: Request) => Promise<Response>,
  runtimeOverride?: SentryActionRuntime,
): Promise<Response> {
  if (request.method !== "POST") return fallback(request);
  const start = Date.now();
  const deadline = start + REQUEST_BUDGET_MS;
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const rawBody = await request.clone().text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  let payload: SlackSelectPayload;
  try {
    payload = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "null") as SlackSelectPayload;
  } catch {
    return fallback(request);
  }
  const action = payload?.type === "block_actions" ? payload.actions?.[0] : undefined;
  const actionId = action?.action_id ?? "";
  const isDone = actionId.startsWith(`${SENTRY_ACTION_DONE_PREFIX}:`);
  const isAction = actionId.startsWith(`${SENTRY_ACTION_PREFIX}:`);
  if (!isAction && !isDone) return fallback(request);

  const runtime = runtimeOverride ?? loadSentryActionRuntime();
  if (runtime.signingSecrets.length === 0 || !runtime.botToken || !runtime.store || !runtime.teamId) {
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
  const modalCtx = parseDigestModalMeta(payload.view);
  const clickerId = payload.user?.id ?? "";
  const sourceChannelId = payload.channel?.id || modalCtx?.channelId;
  const panelCtx = parsePanelActionBlockId(action?.block_id);
  const noticeThreadTs = payload.message?.thread_ts || payload.container?.thread_ts;
  const noticeCtx = { channelId: sourceChannelId, userId: clickerId, threadTs: noticeThreadTs };
  const reply = (text: string) => replyNotice(runtime, payload.response_url, text, modalCtx, noticeCtx);
  if (!clickerId || !runtime.allowedSenderIds.has(clickerId) || runtime.blockedSenderIds.has(clickerId)) {
    return replyNotice(runtime, payload.response_url, "无权执行 Sentry 状态处置，请联系 FinTech 值守管理员。", undefined, noticeCtx);
  }
  if (runtime.allowedChannelIds && (!sourceChannelId || !runtime.allowedChannelIds.has(sourceChannelId))) {
    return reply("当前频道未开启 Sentry 快捷处置权限。");
  }
  if (isDone) return reply("该 Sentry Issue 已通过快捷菜单完成处置，无需重复操作。");
  if (!runtime.sentryToken || !runtime.sentryBaseUrl || !runtime.sentryOrg || runtime.allowedProjects.size === 0) {
    return reply("Sentry 写入配置未就绪，请联系值守管理员。");
  }

  const idMatch = ACTION_ID_RE.exec(actionId);
  const parts = (action?.selected_option?.value ?? "").split("|");
  const [rawOp, valSentryId, rawMid, rawIdent] = parts;
  if (
    !idMatch || parts.length !== 4 || !rawOp || !Object.hasOwn(OP_SPECS, rawOp) ||
    valSentryId !== idMatch[1] || (rawMid && !MULTICA_ID_RE.test(rawMid)) || (rawIdent && !FIN_IDENT_RE.test(rawIdent))
  ) {
    return reply("下拉选项数据校验失败，请联系值守管理员。");
  }
  const op = rawOp as SentryActionOp;
  const sentryId = idMatch[1]!;
  const isEphemeral = Boolean(payload.container?.is_ephemeral);
  const sourceMessageTs = payload.message?.ts ?? payload.container?.message_ts;
  const sourceThreadTs =
    modalCtx?.receiptThreadTs ||
    panelCtx?.receiptThreadTs ||
    payload.container?.thread_ts ||
    payload.message?.thread_ts ||
    (isEphemeral ? undefined : sourceMessageTs);
  const dedupScopeTs = modalCtx
    ? (modalCtx.receiptThreadTs ?? modalCtx.snapshotId)
    : isEphemeral
      ? (sourceThreadTs ?? sourceMessageTs ?? "nomsg")
      : (sourceMessageTs ?? "nomsg");
  const doneKey = `sentry_action_done:${runtime.sentryOrg}:${sentryId}:${dedupScopeTs}`;
  const lockKey = `sentry_action_lock:${runtime.sentryOrg}:${sentryId}`;
  const lockOwner = `${clickerId}:${randomUUID()}`;

  try {
    const prevOp = await runtime.store.get(doneKey);
    if (prevOp) {
      if (modalCtx && !payload.response_url && Object.hasOwn(OP_SPECS, prevOp)) {
        const doneOp = prevOp as SentryActionOp;
        await refreshDigestModal({
          store: runtime.store, botToken: runtime.botToken, fetchImpl: runtime.fetchImpl, meta: modalCtx,
          sentryOrg: runtime.sentryOrg, notice: "ℹ️ 该消息上的此 Issue 已完成处置，无需重复提交。",
          updater: (it) => { if (it.sentryId !== sentryId) return false; it.sentryDoneText = OP_SPECS[doneOp].doneButtonText; it.sentryDoneOp = doneOp; return true; },
        }).catch(() => {});
        return new Response("", { status: 200 });
      }
      return reply("该消息上的此 Issue 已完成处置，无需重复提交。");
    }
    if (!(await runtime.store.setIfAbsent(lockKey, lockOwner, LOCK_TTL_SECONDS))) {
      return reply("该 Issue 正在处置中，请稍候数秒。");
    }
  } catch (err) {
    console.warn("[sentry-action] store_failed", err);
    return reply("状态存储暂时不可用，请稍后重试。");
  }

  const callSentry = (method: "GET" | "PUT", body?: Record<string, unknown>): Promise<SentryIssueData> =>
    sentryIssueRequest({
      baseUrl: runtime.sentryBaseUrl, org: runtime.sentryOrg, token: runtime.sentryToken,
      method, sentryId, body, timeoutMs: boundedMs(deadline, 900, 1_800), fetchImpl: runtime.fetchImpl,
    });

  try {
    const before = await callSentry("GET");
    const issueOrg = extractIssueOrg(before);
    const issueProject = String(before.project?.slug ?? "").toLowerCase();
    if (String(before.id ?? "") !== sentryId || issueOrg !== runtime.sentryOrg.toLowerCase() || !runtime.allowedProjects.has(issueProject)) {
      return reply("目标 Issue 不属于授权的 FinTech Sentry 项目，已拒绝写入。");
    }
    const shortId = String(before.shortId ?? `Issue #${sentryId}`).slice(0, 80);
    const permalink = sanitizeSentryPermalink(before.permalink);
    const alreadyDone = matchesSentryTargetState(before, op);

    if (!alreadyDone) {
      const updated = await callSentry("PUT", OP_SPECS[op].payload);
      if (!matchesSentryTargetState(updated, op)) {
        let after: SentryIssueData;
        try {
          after = await callSentry("GET");
        } catch {
          return reply(`已向 Sentry 提交「${OP_SPECS[op].label}」（${shortId}），但写后回读超时，请在 Sentry 页面确认最终状态。`);
        }
        if (!matchesSentryTargetState(after, op)) {
          return reply(`已向 Sentry 提交「${OP_SPECS[op].label}」（${shortId}），但回读状态与预期不一致，请到 Sentry 页面核对。`);
        }
      }
    }

    const updatedBlocks = replaceSentrySelectWithDone(payload.message?.blocks, actionId, sentryId, op);
    const issueRef = permalink ? `<${permalink}|${escapeSlackMrkdwn(shortId)}>` : escapeSlackMrkdwn(shortId);
    const receipt = `✅ <@${clickerId}> 已将 ${issueRef}${rawIdent ? `（${rawIdent}）` : ""} 在 Sentry 设为 *${OP_SPECS[op].label}*${alreadyDone ? "（Sentry 原已处于该状态）" : ""}`;
    const followupTimeout = boundedMs(deadline, 500, 1_200);

    const followups: Array<Promise<unknown>> = [
      runtime.store.set(doneKey, op, DONE_TTL_SECONDS).catch(() => {}),
    ];
    if (sourceChannelId && sourceThreadTs) {
      followups.push(
        slackApi(
          runtime,
          "chat.postMessage",
          { channel: sourceChannelId, thread_ts: sourceThreadTs, text: receipt, unfurl_links: false, unfurl_media: false },
          followupTimeout,
        ).catch((err) => console.warn("[sentry-action] receipt_failed", err)),
      );
    }
    if (modalCtx) {
      followups.push(
        refreshDigestModal({
          store: runtime.store, botToken: runtime.botToken, fetchImpl: runtime.fetchImpl, meta: modalCtx,
          sentryOrg: runtime.sentryOrg, notice: receipt, timeoutMs: followupTimeout,
          updater: (it) => {
            if (it.sentryId !== sentryId) return false;
            it.sentryDoneText = OP_SPECS[op].doneButtonText;
            it.sentryDoneOp = op;
            return true;
          },
        }).catch((err) => console.warn("[sentry-action] modal_update_failed", err)),
      );
    } else if (isEphemeral) {
      followups.push(
        applyEphemeralPanelUpdate({
          store: runtime.store, fetchImpl: runtime.fetchImpl, responseUrl: payload.response_url,
          blockId: action?.block_id, messageBlocks: payload.message?.blocks,
          transform: (blocks) => replaceSentrySelectWithDone(blocks, actionId, sentryId, op),
          fallbackText: payload.message?.text ?? receipt, timeoutMs: followupTimeout,
        }).catch((err) => console.warn("[sentry-action] ephemeral_update_failed", err)),
      );
    } else if (sourceChannelId && sourceMessageTs && updatedBlocks) {
      followups.push(
        slackApi(
          runtime, "chat.update",
          { channel: sourceChannelId, ts: sourceMessageTs, text: payload.message?.text ?? receipt, blocks: updatedBlocks },
          followupTimeout,
        ).catch((err) => console.warn("[sentry-action] chat_update_failed", err)),
      );
    }
    if (rawMid && !alreadyDone) {
      followups.push(
        syncMulticaClosed(runtime, { multicaIssueId: rawMid, clickerId, op, timeoutMs: followupTimeout }).catch((err) =>
          console.warn("[sentry-action] multica_sync_failed", err),
        ),
      );
    }
    await Promise.allSettled(followups);
    return new Response("", { status: 200 });
  } catch (err) {
    const msg =
      err instanceof SentryApiError && err.status === 403
        ? "Sentry Token 缺少 event:write 权限，无法更新状态，请联系值守管理员。"
        : err instanceof SentryApiError && err.status === 404
          ? "未在 Sentry 中找到该 Issue，请确认是否已被删除或合并。"
          : `Sentry 状态更新失败（${err instanceof Error ? err.message : "unknown"}），请稍后重试。`;
    return reply(msg);
  } finally {
    await runtime.store.releaseIfOwner(lockKey, lockOwner).catch(() => {});
  }
}
