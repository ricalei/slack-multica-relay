import { Buffer } from 'node:buffer';
import { Receiver } from "@upstash/qstash";
import { loadRelayConfig, type RelayConfig } from "./config.js";
import { verifySlackSignature } from "./signature.js";
import {
  findTargetMention,
  hasGitHubPrUrl,
  hasGitHubPrUrlInMessage,
  isCancelCommand,
  canCancelTask,
  isSlackId,
  isSupportedMessage,
  isSupportedBotMessage,
  extractBotIdentity,
  isValidBotMentionFields,
  isBotMessageAdmitted,
  isOwnerGroupWithoutSelfMention,
  type SlackMessageEvent,
} from "./mentions.js";
import {
  findReleaseApproval,
  type ReleaseApprovalMatch,
} from "./release-approval.js";
import {
  routeSlackThreadEvent,
  digest,
  threadKey,
  messageKey,
  type SlackThreadEvent,
} from "./thread-router.js";
import { assignee, threadScopeId } from "./multica-api.js";
import { UpstashThreadStore } from "./thread-store.js";
import { enqueue } from "./queue.js";
import { handleSentryBatchResolve } from "./sentry-batch-resolve.js";
import { handleDmCardEnrich } from "./dm-card-enrich.js";
import { allowedChannel, canLogBot, acceptPersonal, tagPersonal, consumePersonal, deliverReviewOrChief, personalAdmitted } from "./chief.js";
import { ChiefLedger } from "./chief-ledger.js";
import { compactEvent } from "./task-presentation.js";

export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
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
      if (bytes > 256 * 1024) throw new Error("body_too_large");
      parts.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).toString("utf8");
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function isDirectMessageChannel(channelId: string): boolean {
  return /^D[A-Z0-9]+$/u.test(channelId);
}
function hasBotAuthorization(body: Record<string, unknown>, botUserId: string): boolean {
  const auths = body.authorizations;
  if (!Array.isArray(auths)) return false;
  return auths.some(
    (entry) => record(entry) && entry.is_bot === true && entry.user_id === botUserId,
  );
}
function routeConfig(id: "review" | "bug" | "progress", config: RelayConfig): RelayConfig | undefined {
  if (id === "review") return config;
  const closedBots = { allowUserProxyBots: false, userProxyAllowedSenderIds: new Set<string>(), allowAllBots: false, allowedBotIds: new Set<string>(), allowAllApps: false, allowedAppIds: new Set<string>() };
  if (id === "progress") {
    const progress = config.progressRoute;
    if (!progress) return undefined;
    const { allowedSenderIds, allowAllSenders, allowedChannelIds, allowAllChannels, slackReactionToken, ...progressApi } = progress;
    return {
      ...config, ...progressApi, ...closedBots,
      allowedChannelIds, allowAllChannels,
      slackReactionToken: slackReactionToken ?? "",
      ...(allowAllSenders !== undefined && allowedSenderIds !== undefined
        ? { allowedSenderIds, allowAllSenders }
        : {}),
      targetUserIds: new Set([progress.botUserId]), targetSubteamIds: new Set(),
      cancelKeywords: new Set(),
    };
  }
  const bug = config.bugRoute;
  if (!bug) return undefined;
  const { allowedSenderIds, allowAllSenders, ...bugApi } = bug;
  return {
    ...config,
    ...bugApi, ...closedBots,
    ...(allowAllSenders !== undefined && allowedSenderIds !== undefined
      ? { allowedSenderIds, allowAllSenders }
      : {}),
    targetUserIds: new Set([bug.botUserId]),
    targetSubteamIds: new Set(),
  };
}
function routeTarget(config: RelayConfig): string {
  const target = assignee(config);
  return digest(JSON.stringify([config.multicaApiBaseUrl, config.multicaWorkspaceId,
    config.multicaProjectId, target.type, target.id, threadScopeId(config)]));
}
function admitted(event: SlackThreadEvent, config: RelayConfig): boolean {
  if (event.routeId === "bug" && event.senderUserId !== config.ownerSlackUserId) return false;
  const isDm = isDirectMessageChannel(event.channelId);
  // Queued messages without a route predate route selection and default to Review.
  if (config.bugRoute && isDm && (event.routeId === "review" || event.routeId === undefined)) return false;
  if (event.taskType === "release_approval") {
    if (
      event.teamId !== config.teamId ||
      config.blockedChannelIds.has(event.channelId) ||
      event.operation !== "dispatch" ||
      event.threadTs !== event.messageTs
    )
      return false;
    const current = findReleaseApproval(
      {
        type: "message",
        channel: event.channelId,
        user: event.senderUserId,
        bot_id: event.releaseApproval.sourceBotId,
        app_id: event.releaseApproval.sourceAppId,
        ts: event.messageTs,
        text: event.text,
      },
      config,
    );
    return (
      current?.version === event.releaseApproval.version &&
      current.prUrl === event.releaseApproval.prUrl &&
      current.sourceAppId === event.releaseApproval.sourceAppId &&
      current.sourceBotId === event.releaseApproval.sourceBotId
    );
  }
  if (event.senderType === "bot") return isBotMessageAdmitted(event, config) || canLogBot(event, config);
  const isDmBot = isDm && (event.routeId === "bug" || event.routeId === "progress");
  const mentionOk =
    (isDmBot &&
      event.mention?.type === "user" &&
      config.targetUserIds.has(event.mention.id)) ||
    !!findTargetMention(
      event.text,
      config.targetUserIds,
      config.targetSubteamIds,
    );
  return (
    event.teamId === config.teamId &&
    event.senderUserId !== undefined &&
    (isDmBot ||
      config.allowAllChannels ||
      config.allowedChannelIds.has(event.channelId)) &&
    !config.blockedChannelIds.has(event.channelId) &&
    (config.allowAllSenders ||
      config.allowedSenderIds.has(event.senderUserId)) &&
    !config.blockedSenderIds.has(event.senderUserId) &&
    mentionOk
  );
}
function parsedEvent(value: unknown): SlackThreadEvent {
  const invalidBase =
    !record(value) ||
    !isSlackId(value.teamId) ||
    !isSlackId(value.channelId) ||
    ["messageTs", "threadTs"].some(
      (k) =>
        typeof value[k] !== "string" || !/^\d+\.\d{1,6}$/u.test(value[k] as string),
    ) ||
    typeof value.text !== "string";
  if (invalidBase || !record(value)) throw new Error("invalid_event");
  if (value.routeId !== undefined || value.routeTarget !== undefined) {
    if (!["review", "bug", "progress"].includes(String(value.routeId)) ||
      typeof value.routeTarget !== "string" || !/^[a-f0-9]{64}$/u.test(value.routeTarget) ||
      (value.routeId !== "review" && value.taskType === "release_approval"))
      throw new Error("invalid_event");
  }
  if (
    value.hasPrUrl !== undefined &&
    (value.hasPrUrl !== true || (value.routeId !== undefined && value.routeId !== "review") || value.taskType === "release_approval")
  )
    throw new Error("invalid_event");
  if (value.taskType === "release_approval") {
    const approval = value.releaseApproval;
    if (
      !isSlackId(value.senderUserId) ||
      value.senderType !== undefined || value.sourceBotId !== undefined || value.sourceAppId !== undefined ||
      value.operation !== "dispatch" || value.mention !== undefined ||
      !record(approval) ||
      typeof approval.version !== "string" || !/^v\d+\.\d+\.\d+$/u.test(approval.version) ||
      typeof approval.prUrl !== "string" ||
      !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/u.test(approval.prUrl) ||
      !isSlackId(approval.sourceAppId) || !isSlackId(approval.sourceBotId)
    )
      throw new Error("invalid_event");
    return value as unknown as SlackThreadEvent;
  }
  const senderType = value.senderType;
  if (
    (senderType !== undefined && senderType !== "human" && senderType !== "bot") ||
    (value.taskType !== undefined && !["mention_review", "bug_resolver", "progress_update"].includes(String(value.taskType))) ||
    ((value.routeId === "bug") !== (value.taskType === "bug_resolver")) ||
    ((value.routeId === "progress") !== (value.taskType === "progress_update")) ||
    (value.routeId === "progress" && value.operation === "cancel") ||
    !record(value.mention) || !["user", "subteam"].includes(String(value.mention.type)) ||
    typeof value.mention.id !== "string"
  )
    throw new Error("invalid_event");
  if (senderType === "bot") {
    if (!isValidBotMentionFields(value)) throw new Error("invalid_event");
    return value as unknown as SlackThreadEvent;
  }
  if (
    !isSlackId(value.senderUserId) || value.sourceBotId !== undefined || value.sourceAppId !== undefined ||
    (value.operation !== undefined && value.operation !== "dispatch" && value.operation !== "cancel")
  )
    throw new Error("invalid_event");
  return value as unknown as SlackThreadEvent;
}

function releasePayload(
  body: Record<string, unknown>,
  event: SlackMessageEvent,
  approval: ReleaseApprovalMatch,
): SlackThreadEvent {
  return parsedEvent({
    taskType: "release_approval",
    teamId: body.team_id,
    channelId: event.channel,
    messageTs: event.ts,
    threadTs: event.ts,
    senderUserId: event.user,
    text: event.text,
    operation: "dispatch",
    releaseApproval: approval,
  });
}
function reason(error: unknown): string {
  if (
    error instanceof Error &&
    ["TimeoutError", "AbortError"].includes(error.name)
  )
    return "timeout";
  const codes = [
    "body_too_large",
    "invalid_event",
    "thread_lock_busy",
    "ambiguous_issue_create",
    "ambiguous_comment_create",
    "invalid_thread_state",
    "ambiguous_issue_mapping",
    "invalid_issue_scope",
    "relay_payload_too_large",
    "task_presentation_too_large",
    "comment_lookup_limit",
    "multica_http_error",
    "invalid_multica_response",
    "invalid_comment_cursor",
    "cancellation_pending",
    "cancellation_run_missing",
    "cancellation_new_run",
    "reaction_cleanup_failed",
  ];
  return error instanceof Error && codes.includes(error.message)
    ? error.message
    : "upstream_failed";
}
const permanentConsumerErrors = new Set([
  "invalid_event",
  "invalid_thread_state",
  "ambiguous_issue_mapping",
  "invalid_issue_scope",
  "relay_payload_too_large",
  "task_presentation_too_large",
  "comment_lookup_limit",
]);
export function consumerFailure(code: string): Response {
  if (permanentConsumerErrors.has(code))
    return json({ action: "rejected", error: code, retryable: false });
  return json({ error: code, retryable: true }, 503);
}
export async function acceptSlack(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  source: "primary" | "progress" = "primary",
): Promise<Response> {
  const start = Date.now();
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405);
  let config: RelayConfig;
  try {
    config = loadRelayConfig(env);
  } catch {
    return json({ error: "relay_not_configured" }, 500);
  }
  if (source === "progress") {
    const selected = routeConfig("progress", config);
    if (!selected) return json({ error: "relay_not_configured" }, 500);
    config = selected;
  }
  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return json({ error: "body_too_large" }, 413);
  }
  if (
    !verifySlackSignature(
      raw,
      request.headers.get("x-slack-request-timestamp") ?? undefined,
      request.headers.get("x-slack-signature") ?? undefined,
      config.signingSecret,
    )
  ) {
    console.warn("relay_admission", {
      reason: "invalid_slack_signature",
      hasTimestamp: request.headers.has("x-slack-request-timestamp"),
      hasSignature: request.headers.has("x-slack-signature"),
      contentType: request.headers.get("content-type") ?? "missing",
      bodyBytes: Buffer.byteLength(raw),
    });
    return json({ error: "invalid_slack_signature" }, 401);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (!record(body)) return json({ error: "invalid_envelope" }, 400);
  if (body.type === "url_verification" && typeof body.challenge === "string")
    return json({ challenge: body.challenge });
  if (
    body.type !== "event_callback" ||
    !record(body.event)
  )
    return json({ action: "ignored" });
  const event = body.event as SlackMessageEvent;
  if (source === "primary" && config.chief) {
    const personal = await acceptPersonal(body, body.event, config, start, fetchImpl);
    if (personal) return personal;
  }
  const releaseApproval = source === "primary" ? findReleaseApproval(event, config) : undefined;
  if (releaseApproval) {
    let payload: SlackThreadEvent;
    try {
      payload = { ...releasePayload(body, event, releaseApproval), routeId: "review", routeTarget: routeTarget(config) };
    } catch {
      return json({ error: "invalid_event" }, 400);
    }
    if (!admitted(payload, config))
      return json({ action: "ignored", reason: "not_allowed" });
    return publish(payload, config, start, fetchImpl, body);
  }
  const isDm = typeof event.channel === "string" && isDirectMessageChannel(event.channel);
  const isAuthorizedProgressDm =
    source === "progress" &&
    isDm &&
    Boolean(config.progressRoute) &&
    hasBotAuthorization(body, config.progressRoute!.botUserId);
  const isHuman = isSupportedMessage(event);
  const isBot = !isHuman && source === "primary" && !isDm && isSupportedBotMessage(event);
  const botIdentity = isBot ? extractBotIdentity(event) : undefined;
  const isExplicitlyAllowedProgressBot =
    isBot &&
    typeof event.user === "string" &&
    event.user === config.progressRoute?.botUserId &&
    (event.thread_ts === undefined || event.thread_ts === event.ts) &&
    ((botIdentity?.botId !== undefined && config.allowedBotIds.has(botIdentity.botId)) ||
      (botIdentity?.appId !== undefined && config.allowedAppIds.has(botIdentity.appId)));
  if (
    (!isHuman && !isBot) ||
    (typeof event.user === "string" &&
      (event.user === config.bugRoute?.botUserId ||
        (event.user === config.progressRoute?.botUserId && !isExplicitlyAllowedProgressBot))) ||
    (source === "progress" && event.type !== "app_mention" && !(isAuthorizedProgressDm && event.type === "message"))
  )
    return json({ action: "ignored" });
  const bug = source === "primary" ? config.bugRoute : undefined;
  // Without bot authorization a private message must not fall through to Review.
  if (bug && isDm && !hasBotAuthorization(body, bug.botUserId))
    return json({ action: "ignored", reason: "not_addressed" });
  const bugMention = bug && (isDm
    ? { type: "user" as const, id: bug.botUserId }
    : findTargetMention(event.text as string, new Set([bug.botUserId]), new Set()));
  const targetMention = findTargetMention(event.text as string, config.targetUserIds, config.targetSubteamIds);
  // A coworker's channel mention of the Owner or team remains independent of Rbot.
  const coMention = bugMention && targetMention && isHuman && event.user !== config.ownerSlackUserId &&
    allowedChannel(event.channel, event.channel_type, config);
  const routeId = source === "progress" ? "progress" : bugMention && !coMention ? "bug" : "review";
  if (isBot && routeId !== "review") return json({ action: "ignored" });
  if (source === "primary") config = routeConfig(routeId, config)!;
  const mention = routeId === "bug" ? bugMention : targetMention ??
    (isAuthorizedProgressDm && routeId === "progress" && config.progressRoute
      ? { type: "user" as const, id: config.progressRoute.botUserId }
      : undefined);
  if (!mention) return json({ action: "ignored", reason: "not_addressed" });
  const botFields = isBot ? {
    routeId,
    senderType: "bot" as const,
    ...(typeof event.user === "string" && event.user ? { senderUserId: event.user } : {}),
    ...(botIdentity?.botId ? { sourceBotId: botIdentity.botId } : {}),
    ...(botIdentity?.appId ? { sourceAppId: botIdentity.appId } : {}),
    operation: "dispatch" as const,
  } : undefined;
  if (botFields && !isValidBotMentionFields(botFields))
    return json({ action: "ignored", reason: "bot_not_allowed" });
  let payload: SlackThreadEvent;
  try {
    payload = parsedEvent({
      routeId, routeTarget: routeTarget(config),
      ...(routeId === "bug" ? { taskType: "bug_resolver" } :
        routeId === "progress" ? { taskType: "progress_update" } : {}),
      teamId: body.team_id,
      channelId: event.channel,
      messageTs: event.ts,
      threadTs: event.thread_ts ?? event.ts,
      ...(botFields ?? { senderUserId: event.user }),
      text: event.text,
      ...(routeId === "review" && !hasGitHubPrUrl(event.text as string) && hasGitHubPrUrlInMessage(event) ? { hasPrUrl: true } : {}),
      mention,
      ...(event.files ? { files: event.files } : {}),
    });
  } catch {
    return json({ error: "invalid_event" }, 400);
  }
  payload = compactEvent(payload);
  if (!admitted(payload, config))
    return json({ action: "ignored", reason: isBot ? "bot_not_allowed" : "not_allowed" });
  if (isBot) return publish(payload, config, start, fetchImpl, body);
  if (payload.routeId !== "bug" && isOwnerGroupWithoutSelfMention(
    payload.text,
    payload.senderUserId,
    config.ownerSlackUserId,
    config.targetSubteamIds,
  ))
    return json({ action: "ignored", reason: "self_group_ignored" });
  payload.operation = isCancelCommand(
    payload.text,
    config.targetUserIds,
    config.targetSubteamIds,
    config.cancelKeywords,
  )
    ? "cancel"
    : "dispatch";
  if (
    payload.operation === "cancel" && payload.routeId !== "bug" &&
    !canCancelTask(payload.senderUserId, config.targetUserIds)
  )
    return json({ action: "ignored", reason: "cancel_not_allowed" });
  return publish(payload, config, start, fetchImpl, body);
}

async function publish(
  payload: SlackThreadEvent,
  config: RelayConfig,
  start: number,
  fetchImpl: typeof fetch,
  body: Record<string, unknown>,
): Promise<Response> {
  const scope = payload.routeId === "progress" ? "progress:" : payload.routeId === "bug" ? "bug:" : "";
  const data = config.chief && payload.routeId === "review" ? tagPersonal(payload, body, config) : payload;
  return enqueue(data, (payload.routeId === "progress" ? scope : "") + messageKey(payload),
    scope + threadKey(payload), config, start, fetchImpl, messageKey(payload));
}
export async function consumeQueue(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405);
  let config: RelayConfig;
  try {
    config = loadRelayConfig(env);
  } catch {
    return json({ error: "relay_not_configured" }, 500);
  }
  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return json({ error: "body_too_large" }, 413);
  }
  try {
    const valid = await new Receiver({
      currentSigningKey: config.queueCurrentSigningKey,
      nextSigningKey: config.queueNextSigningKey,
      devMode: false,
    }).verify({
      body: raw,
      signature: request.headers.get("upstash-signature") ?? "",
      url: config.consumerUrl,
    });
    if (!valid) return json({ error: "invalid_queue_signature" }, 401);
  } catch {
    return json({ error: "invalid_queue_signature" }, 401);
  }
  let event: SlackThreadEvent;
  try {
    const data: unknown = JSON.parse(raw);
    if (record(data) && data.taskType === "sentry_batch_resolve")
      return handleSentryBatchResolve(data, env, fetchImpl);
    if (record(data) && data.taskType === "dm_card_enrich")
      return handleDmCardEnrich(data, env, fetchImpl, config.progressRoute);
    if (record(data) && data.routeId === "chief") return consumePersonal(data, config, fetchImpl);
    event = parsedEvent(data);
    if (!personalAdmitted(event, config)) return json({ action: "ignored", reason: "route_changed" });
  } catch {
    return consumerFailure("invalid_event");
  }
  const primary = config;
  if (event.routeId) {
    const selected = routeConfig(event.routeId, config);
    if (!selected || event.routeTarget !== routeTarget(selected))
      return json({ action: "ignored", reason: "route_changed" });
    config = selected;
  }
  if (!admitted(event, config))
    return json({ action: "ignored", reason: "policy_changed" });
  if (
    event.routeId !== "bug" &&
    event.taskType !== "release_approval" &&
    event.senderType !== "bot" &&
    isOwnerGroupWithoutSelfMention(
      event.text,
      event.senderUserId,
      config.ownerSlackUserId,
      config.targetSubteamIds,
    )
  )
    return json({ action: "ignored", reason: "self_group_ignored" });
  // 新消息保留入队时的指令分类，配置变更不能把排队中的取消变成启动任务。
  if (event.taskType !== "release_approval")
    event.operation =
      event.senderType === "bot"
        ? "dispatch"
        : (event.operation ??
          (isCancelCommand(
            event.text,
            config.targetUserIds,
            config.targetSubteamIds,
            config.cancelKeywords,
          )
            ? "cancel"
            : "dispatch"));
  if (
    event.operation === "cancel" && event.routeId !== "bug" &&
    !canCancelTask(event.senderUserId, config.targetUserIds)
  )
    return json({ action: "ignored", reason: "cancel_not_allowed" });
  const start = Date.now(),
    deadline = AbortSignal.timeout(45000);
  const boundedFetch: typeof fetch = (input, init = {}) => {
    deadline.throwIfAborted();
    return fetchImpl(input, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
  };
  try {
    // Owner cancellation also supersedes earlier Chief commands, even when no Bug run exists.
    if (primary.chief && event.routeId === "bug" && event.operation === "cancel" &&
        event.senderUserId === primary.ownerSlackUserId && /^[CG]/u.test(event.channelId)) {
      await ChiefLedger.connect(primary, boundedFetch).claimOwnerMessage({ ...event, id: "cancel" }, event.messageTs);
    }
    const dispatch = () => routeSlackThreadEvent(
      event,
      {
        ...config,
        dmDutyProjectId: env.SENTRY_DUTY_MULTICA_PROJECT_ID?.trim() || undefined,
        slackBotUserId:
          event.routeId === "bug"
            ? config.bugRoute?.botUserId
            : event.routeId === "progress"
              ? config.progressRoute?.botUserId
              : undefined,
        store: new UpstashThreadStore(
          config.kvRestApiUrl,
          config.kvRestApiToken,
          boundedFetch,
          // Release remains bounded to 2s even after the dispatch deadline expires.
          fetchImpl,
        ),
      },
      boundedFetch,
    );
    const result = config.chief && (!event.routeId || event.routeId === "review")
      ? await deliverReviewOrChief(event, config, boundedFetch, dispatch) : await dispatch();
    console.info("relay_dispatch", {
      ...result,
      eventId: digest(messageKey(event)),
      durationMs: Date.now() - start,
    });
    return json(result);
  } catch (error) {
    const code = reason(error);
    console.warn("relay_dispatch", {
      eventId: digest(messageKey(event)),
      reason: code,
      durationMs: Date.now() - start,
    });
    // Acknowledged rejection stops retries for input that cannot fit unchanged.
    return consumerFailure(code);
  }
}
