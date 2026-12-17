import type { ApiConfig } from "./multica-api.js";
export interface RelayConfig extends ApiConfig {
  chief?: ApiConfig & { callbackToken: string; reviewToken: string; botUserId: string; botToken: string };
  bugRoute?: ApiConfig & {
    botUserId: string;
    slackReactionToken: string;
    allowedSenderIds?: Set<string>;
    allowAllSenders?: boolean;
  };
  progressRoute?: ApiConfig & {
    botUserId: string;
    signingSecret: string;
    allowedChannelIds: Set<string>;
    allowAllChannels: boolean;
    allowedSenderIds?: Set<string>;
    allowAllSenders?: boolean;
    slackReactionToken?: string;
  };
  signingSecret: string;
  teamId: string;
  ownerSlackUserId: string;
  targetUserIds: Set<string>;
  targetSubteamIds: Set<string>;
  cancelKeywords: Set<string>;
  allowedChannelIds: Set<string>;
  allowAllChannels: boolean;
  blockedChannelIds: Set<string>;
  allowedSenderIds: Set<string>;
  allowAllSenders: boolean;
  blockedSenderIds: Set<string>;
  allowUserProxyBots: boolean;
  userProxyAllowedSenderIds: Set<string>;
  allowedBotIds: Set<string>;
  allowAllBots: boolean;
  allowedAppIds: Set<string>;
  allowAllApps: boolean;
  blockedBotIds: Set<string>;
  blockedAppIds: Set<string>;
  releaseApprovalChannelId?: string;
  releaseApprovalAppId?: string;
  releaseApprovalBotId?: string;
  slackReactionToken: string;
  kvRestApiUrl: string;
  kvRestApiToken: string;
  queueUrl: string;
  queueToken: string;
  queueCurrentSigningKey: string;
  queueNextSigningKey: string;
  consumerUrl: string;
}
export function loadRelayConfig(
  env: NodeJS.ProcessEnv = process.env,
): RelayConfig {
  const allowedChannels = policyIds(required(env, "SLACK_ALLOWED_CHANNEL_IDS"));
  const blockedChannelIds = ids(env.SLACK_BLOCKED_CHANNEL_IDS);
  const allowedSenders = policyIds(env.SLACK_ALLOWED_SENDER_IDS || "all");
  const blockedSenderIds = ids(env.SLACK_BLOCKED_SENDER_IDS);
  const allowUserProxyBots = booleanFlag(env.SLACK_ALLOW_USER_PROXY_BOTS, true);
  const userProxyAllowedSenderIds = prefixedIds(
    env.SLACK_USER_PROXY_ALLOWED_SENDER_IDS,
    /^[UW][A-Z0-9]+$/u,
  );
  const allowedBots = optionalPolicyIds(env.SLACK_ALLOWED_BOT_IDS, /^B[A-Z0-9]+$/u);
  const allowedApps = optionalPolicyIds(env.SLACK_ALLOWED_APP_IDS, /^A[A-Z0-9]+$/u);
  const blockedBotIds = prefixedIds(env.SLACK_BLOCKED_BOT_IDS, /^B[A-Z0-9]+$/u);
  const blockedAppIds = prefixedIds(env.SLACK_BLOCKED_APP_IDS, /^A[A-Z0-9]+$/u);
  const targetUserIds = ids(env.SLACK_TARGET_USER_IDS);
  const targetSubteamIds = ids(env.SLACK_TARGET_SUBTEAM_IDS);
  const releaseApproval = releaseApprovalConfig(env);
  const ownerSlackUserId = required(env, "RELAY_OWNER_SLACK_USER_ID");
  if (!/^[UW][A-Z0-9]+$/u.test(ownerSlackUserId))
    throw new Error("invalid_identifier");
  if (!targetUserIds.size && !targetSubteamIds.size)
    throw new Error("missing_mention_target");
  const type = env.MULTICA_ASSIGNEE_TYPE?.trim() || "agent";
  if (type !== "agent" && type !== "squad") throw new Error("invalid_assignee_type");
  const targetId = env.MULTICA_ASSIGNEE_ID?.trim() || (type === "agent" ? env.MULTICA_AGENT_ID?.trim() : undefined);
  if (!targetId) throw new Error("relay_not_configured");
  const legacy = env.MULTICA_LEGACY_AGENT_ID?.trim() || undefined;
  const scope = env.MULTICA_THREAD_SCOPE_ID?.trim() || undefined;
  if (legacy && (type !== "squad" || scope !== legacy)) throw new Error("invalid_migration_scope");
  const bugKeys = ["SLACK_BUG_BOT_USER_ID", "MULTICA_BUG_WORKSPACE_ID", "MULTICA_BUG_PROJECT_ID", "MULTICA_BUG_AGENT_ID"];
  const bugEnabled = bugKeys.some(key => env[key]?.trim());
  if (bugEnabled && (bugKeys.some(key => !env[key]?.trim()) ||
    !/^[UW][A-Z0-9]+$/u.test(env.SLACK_BUG_BOT_USER_ID!.trim()) ||
    targetUserIds.has(env.SLACK_BUG_BOT_USER_ID!.trim())))
    throw new Error("invalid_bug_route_config");
  const bugAllowedSenders = bugEnabled && env.SLACK_BUG_ALLOWED_SENDER_IDS?.trim()
    ? policyIds(env.SLACK_BUG_ALLOWED_SENDER_IDS)
    : undefined;
  const progressKeys = ["SLACK_PROGRESS_BOT_USER_ID", "SLACK_PROGRESS_SIGNING_SECRET", "SLACK_PROGRESS_CHANNEL_ID", "MULTICA_PROGRESS_WORKSPACE_ID", "MULTICA_PROGRESS_PROJECT_ID", "MULTICA_PROGRESS_AGENT_ID"];
  const progressEnabled = progressKeys.some(key => env[key]?.trim());
  let progressChannels: { ids: Set<string>; all: boolean } | undefined;
  let progressAllowedSenders: { ids: Set<string>; all: boolean } | undefined;
  if (progressEnabled) {
    if (
      progressKeys.some(key => !env[key]?.trim()) ||
      !/^[UW][A-Z0-9]+$/u.test(env.SLACK_PROGRESS_BOT_USER_ID!.trim()) ||
      targetUserIds.has(env.SLACK_PROGRESS_BOT_USER_ID!.trim()) ||
      env.SLACK_PROGRESS_BOT_USER_ID!.trim() === env.SLACK_BUG_BOT_USER_ID?.trim()
    )
      throw new Error("invalid_progress_route_config");
    try {
      progressChannels = policyIds(env.SLACK_PROGRESS_CHANNEL_ID!);
    } catch {
      throw new Error("invalid_progress_route_config");
    }
    if (!progressChannels.all && [...progressChannels.ids].some(id => !/^C[A-Z0-9]+$/u.test(id)))
      throw new Error("invalid_progress_route_config");
    if (env.SLACK_PROGRESS_ALLOWED_SENDER_IDS?.trim()) {
      progressAllowedSenders = policyIds(env.SLACK_PROGRESS_ALLOWED_SENDER_IDS);
    }
  }
  let chief: RelayConfig["chief"];
  if (booleanFlag(env.CHIEF_LEDGER_ENABLED, false)) {
    const agent = required(env, "MULTICA_CHIEF_AGENT_ID");
    const project = required(env, "MULTICA_CHIEF_PROJECT_ID");
    const workspace = required(env, "MULTICA_CHIEF_WORKSPACE_ID");
    const callbackToken = required(env, "CHIEF_CALLBACK_TOKEN");
    const reviewToken = required(env, "CHIEF_REVIEW_CALLBACK_TOKEN");
    if (!bugEnabled || ownerSlackUserId === env.SLACK_BUG_BOT_USER_ID?.trim() ||
        [workspace, project, agent].some(id => !/^[\w-]+$/u.test(id)) ||
        [targetId, legacy, env.MULTICA_BUG_AGENT_ID?.trim(), env.MULTICA_PROGRESS_AGENT_ID?.trim()].includes(agent) ||
        [env.MULTICA_PROJECT_ID, env.MULTICA_BUG_PROJECT_ID, env.MULTICA_PROGRESS_PROJECT_ID].some(id => id?.trim() === project) ||
        [callbackToken, reviewToken].some(token => !/^\S{32,}$/u.test(token)) || callbackToken === reviewToken)
      throw new Error("invalid_chief_config");
    chief = {
      callbackToken, reviewToken, botUserId: required(env, "SLACK_BUG_BOT_USER_ID"),
      botToken: required(env, "SLACK_BOT_TOKEN"),
      multicaApiBaseUrl: https(required(env, "MULTICA_API_BASE_URL")),
      multicaApiToken: required(env, "MULTICA_API_TOKEN"),
      multicaWorkspaceId: workspace, multicaProjectId: project,
      multicaAssigneeType: "agent", multicaAssigneeId: agent,
    };
  }
  const progressReactionToken =
    [env.SLACK_PROGRESS_BOT_TOKEN, env.SLACK_INTERN_BOT_TOKEN]
      .map((s) => (s ?? "").trim())
      .find((s) => s.length > 0);
  return {
    ...(chief ? { chief } : {}),
    ...(progressEnabled && progressChannels ? { progressRoute: {
      botUserId: required(env, "SLACK_PROGRESS_BOT_USER_ID"),
      signingSecret: required(env, "SLACK_PROGRESS_SIGNING_SECRET"),
      allowedChannelIds: progressChannels.ids,
      allowAllChannels: progressChannels.all,
      ...(progressAllowedSenders ? {
        allowedSenderIds: progressAllowedSenders.ids,
        allowAllSenders: progressAllowedSenders.all,
      } : {}),
      ...(progressReactionToken ? { slackReactionToken: progressReactionToken } : {}),
      multicaApiBaseUrl: https(required(env, "MULTICA_API_BASE_URL")),
      multicaApiToken: required(env, "MULTICA_API_TOKEN"),
      multicaWorkspaceId: required(env, "MULTICA_PROGRESS_WORKSPACE_ID"),
      multicaProjectId: required(env, "MULTICA_PROGRESS_PROJECT_ID"),
      multicaAssigneeType: "agent" as const,
      multicaAssigneeId: required(env, "MULTICA_PROGRESS_AGENT_ID"),
      multicaThreadScopeId: "progress:" + required(env, "MULTICA_PROGRESS_AGENT_ID"),
      multicaLegacyAgentId: undefined,
    } } : {}),
    ...(bugEnabled ? { bugRoute: {
      botUserId: required(env, "SLACK_BUG_BOT_USER_ID"),
      multicaApiBaseUrl: https(required(env, "MULTICA_API_BASE_URL")),
      multicaApiToken: required(env, "MULTICA_API_TOKEN"),
      multicaWorkspaceId: required(env, "MULTICA_BUG_WORKSPACE_ID"),
      multicaProjectId: required(env, "MULTICA_BUG_PROJECT_ID"),
      multicaAssigneeType: "agent" as const,
      multicaAssigneeId: required(env, "MULTICA_BUG_AGENT_ID"),
      multicaThreadScopeId: "bug:" + required(env, "MULTICA_BUG_AGENT_ID"),
      multicaLegacyAgentId: undefined,
      slackReactionToken: required(env, "SLACK_BOT_TOKEN"),
      ...(bugAllowedSenders ? {
        allowedSenderIds: bugAllowedSenders.ids,
        allowAllSenders: bugAllowedSenders.all,
      } : {}),
    } } : {}),
    signingSecret: required(env, "SLACK_SIGNING_SECRET"),
    teamId: required(env, "SLACK_TEAM_ID"),
    ownerSlackUserId,
    allowedChannelIds: allowedChannels.ids,
    allowAllChannels: allowedChannels.all,
    blockedChannelIds,
    allowedSenderIds: allowedSenders.ids,
    allowAllSenders: allowedSenders.all,
    blockedSenderIds,
    allowUserProxyBots,
    userProxyAllowedSenderIds,
    allowedBotIds: allowedBots.ids,
    allowAllBots: allowedBots.all,
    allowedAppIds: allowedApps.ids,
    allowAllApps: allowedApps.all,
    blockedBotIds,
    blockedAppIds,
    ...releaseApproval,
    targetUserIds,
    targetSubteamIds,
    cancelKeywords: cancelKeywords(env.SLACK_CANCEL_KEYWORDS),
    multicaApiBaseUrl: https(required(env, "MULTICA_API_BASE_URL")),
    multicaApiToken: required(env, "MULTICA_API_TOKEN"),
    multicaWorkspaceId: required(env, "MULTICA_WORKSPACE_ID"),
    multicaProjectId: required(env, "MULTICA_PROJECT_ID"),
    multicaAssigneeType: type,
    multicaAssigneeId: targetId,
    multicaThreadScopeId: scope,
    multicaLegacyAgentId: legacy,
    slackReactionToken: required(env, "SLACK_USER_TOKEN"),
    kvRestApiUrl: https(required(env, "KV_REST_API_URL")),
    kvRestApiToken: required(env, "KV_REST_API_TOKEN"),
    queueUrl: https(env.QSTASH_URL?.trim() || "https://qstash.upstash.io"),
    queueToken: required(env, "QSTASH_TOKEN"),
    queueCurrentSigningKey: required(env, "QSTASH_CURRENT_SIGNING_KEY"),
    queueNextSigningKey: required(env, "QSTASH_NEXT_SIGNING_KEY"),
    consumerUrl: https(required(env, "RELAY_CONSUMER_URL")),
  };
}
function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error("relay_not_configured");
  return value;
}
function ids(value: string | undefined): Set<string> {
  const values = (value ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (values.some((x) => !/^[A-Z][A-Z0-9]+$/u.test(x)))
    throw new Error("invalid_identifier");
  return new Set(values);
}

function releaseApprovalConfig(env: NodeJS.ProcessEnv): {
  releaseApprovalChannelId?: string;
  releaseApprovalAppId?: string;
  releaseApprovalBotId?: string;
} {
  const values = [
    env.SLACK_RELEASE_APPROVAL_CHANNEL_ID?.trim(),
    env.SLACK_RELEASE_APPROVAL_APP_ID?.trim(),
    env.SLACK_RELEASE_APPROVAL_BOT_ID?.trim(),
  ];
  const configured = values.filter(Boolean);
  if (!configured.length) return {};
  if (
    configured.length !== values.length ||
    values.some((value) => !value || !/^[A-Z][A-Z0-9]+$/u.test(value))
  )
    throw new Error("invalid_release_approval_config");
  return {
    releaseApprovalChannelId: values[0],
    releaseApprovalAppId: values[1],
    releaseApprovalBotId: values[2],
  };
}
function policyIds(value: string): { ids: Set<string>; all: boolean } {
  const normalized = value.trim();
  if (normalized.toLowerCase() === "all") return { ids: new Set(), all: true };
  const parsed = ids(normalized);
  if (!parsed.size) throw new Error("invalid_allowlist");
  return { ids: parsed, all: false };
}
function prefixedIds(value: string | undefined, pattern: RegExp): Set<string> {
  const parsed = ids(value);
  for (const id of parsed) {
    if (!pattern.test(id)) throw new Error("invalid_identifier");
  }
  return parsed;
}
function optionalPolicyIds(
  value: string | undefined,
  pattern?: RegExp,
): {
  ids: Set<string>;
  all: boolean;
} {
  const normalized = (value ?? "").trim();
  if (!normalized) return { ids: new Set(), all: false };
  const parsed = policyIds(normalized);
  if (pattern && !parsed.all) {
    for (const id of parsed.ids) {
      if (!pattern.test(id)) throw new Error("invalid_identifier");
    }
  }
  return parsed;
}
function booleanFlag(value: string | undefined, defaultValue: boolean): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error("invalid_boolean");
}
function https(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw new Error("invalid_service_url");
  return value.replace(/\/+$/u, "");
}

function cancelKeywords(value: string | undefined): Set<string> {
  const keywords = (value ?? "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  return new Set(keywords.length ? keywords : ["cancel", "取消"]);
}
