export type MentionType = 'user' | 'subteam';

export interface MentionMatch {
  type: MentionType;
  id: string;
}

const USER_MENTION = /<@([A-Z0-9]+)(?:\|[^>]+)?>/gu;
const SUBTEAM_MENTION = /<!subteam\^([A-Z0-9]+)(?:\|[^>]+)?>/gu;
const GITHUB_PR_URL =
  /(?:^|[\s<(（\[：:，,])https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*(?=[/?#\s<>|)）\],.;!?，。；！？]|$)/u;
const BOT_REPORT_PREFIX =
  /^(?:\s*(?:<@[A-Z0-9]+(?:\|[^>]+)?>|<!subteam\^[A-Z0-9]+(?:\|[^>]+)?>)[:：,，]?)*\s*(?::robot_face:|🤖)/u;

export interface BotIdentity {
  isBot: boolean;
  botId?: string;
  appId?: string;
}

export function extractBotIdentity(event: SlackMessageEvent): BotIdentity {
  const profile =
    event.bot_profile && typeof event.bot_profile === 'object' && !Array.isArray(event.bot_profile)
      ? (event.bot_profile as Record<string, unknown>)
      : undefined;
  const botId =
    typeof event.bot_id === 'string' && event.bot_id
      ? event.bot_id
      : typeof profile?.id === 'string' && profile.id
        ? profile.id
        : undefined;
  const appId =
    typeof event.app_id === 'string' && event.app_id
      ? event.app_id
      : typeof profile?.app_id === 'string' && profile.app_id
        ? profile.app_id
        : undefined;
  const subtype = typeof event.subtype === 'string' ? event.subtype : undefined;
  const isBot = Boolean(botId || appId || subtype === 'bot_message' || profile);
  return { isBot, botId, appId };
}

export function hasGitHubPrUrl(text: string): boolean {
  return GITHUB_PR_URL.test(text);
}

export function isBotReportMessage(text: string): boolean {
  return BOT_REPORT_PREFIX.test(text);
}

export function findTargetMention(
  text: string,
  targetUserIds: ReadonlySet<string>,
  targetSubteamIds: ReadonlySet<string>,
): MentionMatch | undefined {
  for (const match of text.matchAll(USER_MENTION)) {
    if (targetUserIds.has(match[1]!)) return { type: 'user', id: match[1]! };
  }
  for (const match of text.matchAll(SUBTEAM_MENTION)) {
    if (targetSubteamIds.has(match[1]!)) return { type: 'subteam', id: match[1]! };
  }
  return undefined;
}

export function isSupportedMessage(event: SlackMessageEvent): boolean {
  const subtype = typeof event.subtype === 'string' ? event.subtype : undefined;
  const { isBot } = extractBotIdentity(event);
  return (event.type === 'message' || event.type === 'app_mention')
    && typeof event.channel === 'string'
    && typeof event.ts === 'string'
    && typeof event.text === 'string'
    && !isBot
    && !['bot_message', 'message_changed', 'message_deleted'].includes(subtype ?? '');
}

export function isSupportedBotMessage(event: SlackMessageEvent): boolean {
  const subtype = typeof event.subtype === 'string' ? event.subtype : undefined;
  const { isBot } = extractBotIdentity(event);
  return event.type === 'message'
    && typeof event.channel === 'string'
    && typeof event.ts === 'string'
    && typeof event.text === 'string'
    && isBot
    && !['message_changed', 'message_deleted'].includes(subtype ?? '');
}

export interface BotAdmissionPolicy {
  teamId: string;
  ownerSlackUserId: string;
  targetUserIds: ReadonlySet<string>;
  targetSubteamIds: ReadonlySet<string>;
  allowedChannelIds: ReadonlySet<string>;
  allowAllChannels: boolean;
  blockedChannelIds: ReadonlySet<string>;
  allowedSenderIds: ReadonlySet<string>;
  allowAllSenders: boolean;
  blockedSenderIds: ReadonlySet<string>;
  allowUserProxyBots: boolean;
  userProxyAllowedSenderIds: ReadonlySet<string>;
  allowedBotIds: ReadonlySet<string>;
  allowAllBots: boolean;
  allowedAppIds: ReadonlySet<string>;
  allowAllApps: boolean;
  blockedBotIds: ReadonlySet<string>;
  blockedAppIds: ReadonlySet<string>;
  releaseApprovalBotId?: string;
  releaseApprovalAppId?: string;
  bugRoute?: { botUserId: string };
  progressRoute?: { botUserId: string };
}

export interface BotAdmissionEvent {
  routeId?: 'review' | 'bug' | 'progress';
  taskType?: string;
  teamId: string;
  channelId: string;
  senderUserId?: string;
  sourceBotId?: string;
  sourceAppId?: string;
  text: string;
  operation?: 'dispatch' | 'cancel';
}

export function isSlackId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z][A-Z0-9]+$/u.test(value);
}

export function isBotId(value: unknown): value is string {
  return typeof value === 'string' && /^B[A-Z0-9]+$/u.test(value);
}

export function isAppId(value: unknown): value is string {
  return typeof value === 'string' && /^A[A-Z0-9]+$/u.test(value);
}

export function isUserId(value: unknown): value is string {
  return typeof value === 'string' && /^[UW][A-Z0-9]+$/u.test(value);
}

export function isValidBotMentionFields(value: Record<string, unknown>): boolean {
  return (
    (value.routeId === undefined || value.routeId === 'review')
    && (value.taskType === undefined || value.taskType === 'mention_review')
    && (value.senderUserId === undefined || isUserId(value.senderUserId))
    && (value.sourceBotId === undefined || isBotId(value.sourceBotId))
    && (value.sourceAppId === undefined || isAppId(value.sourceAppId))
    && (value.sourceBotId !== undefined || value.sourceAppId !== undefined)
    && (value.operation === undefined || value.operation === 'dispatch')
  );
}

export function isBotMessageAdmitted(
  event: BotAdmissionEvent,
  config: BotAdmissionPolicy,
): boolean {
  if (
    (event.routeId !== undefined && event.routeId !== 'review')
    || (event.taskType !== undefined && event.taskType !== 'mention_review')
    || event.teamId !== config.teamId
    || /^D[A-Z0-9]+$/u.test(event.channelId)
    || (!config.allowAllChannels && !config.allowedChannelIds.has(event.channelId))
    || config.blockedChannelIds.has(event.channelId)
    || event.operation === 'cancel'
    || (!event.sourceBotId && !event.sourceAppId)
    || (event.sourceBotId !== undefined
      && (config.blockedBotIds.has(event.sourceBotId)
        || event.sourceBotId === config.releaseApprovalBotId))
    || (event.sourceAppId !== undefined
      && (config.blockedAppIds.has(event.sourceAppId)
        || event.sourceAppId === config.releaseApprovalAppId))
    || event.senderUserId === config.ownerSlackUserId
    || (event.senderUserId !== undefined
      && (event.senderUserId === config.bugRoute?.botUserId
        || event.senderUserId === config.progressRoute?.botUserId
        || config.blockedSenderIds.has(event.senderUserId)))
    || isBotReportMessage(event.text)
    || !hasGitHubPrUrl(event.text)
    || !findTargetMention(event.text, config.targetUserIds, config.targetSubteamIds)
  )
    return false;
  const userProxyAllowed =
    config.allowUserProxyBots
    && event.senderUserId !== undefined
    && config.userProxyAllowedSenderIds.has(event.senderUserId);
  const appBotAllowed =
    (event.sourceBotId !== undefined
      && (config.allowAllBots || config.allowedBotIds.has(event.sourceBotId)))
    || (event.sourceAppId !== undefined
      && (config.allowAllApps || config.allowedAppIds.has(event.sourceAppId)));
  return userProxyAllowed || appBotAllowed;
}

export function isOwnerGroupWithoutSelfMention(
  text: string,
  senderUserId: string | undefined,
  ownerSlackUserId: string,
  targetSubteamIds: ReadonlySet<string>,
): boolean {
  if (!senderUserId || senderUserId !== ownerSlackUserId) return false;
  for (const match of text.matchAll(USER_MENTION)) {
    if (match[1] === ownerSlackUserId) return false;
  }
  for (const match of text.matchAll(SUBTEAM_MENTION)) {
    if (targetSubteamIds.has(match[1]!)) return true;
  }
  return false;
}

export interface SlackMessageEvent {
  type?: unknown;
  team?: unknown;
  channel?: unknown;
  channel_type?: unknown;
  ts?: unknown;
  thread_ts?: unknown;
  user?: unknown;
  text?: unknown;
  subtype?: unknown;
  bot_id?: unknown;
  app_id?: unknown;
  bot_profile?: unknown;
  files?: unknown;
}

export function isCancelCommand(
  text: string,
  targetUserIds: ReadonlySet<string>,
  targetSubteamIds: ReadonlySet<string>,
  cancelKeywords: ReadonlySet<string>,
): boolean {
  if (!findTargetMention(text, targetUserIds, targetSubteamIds)) return false;
  const command = text
    .replace(USER_MENTION, (mention, id: string) => targetUserIds.has(id) ? '' : mention)
    .replace(SUBTEAM_MENTION, (mention, id: string) => targetSubteamIds.has(id) ? '' : mention)
    .trim()
    .toLowerCase();
  return cancelKeywords.has(command);
}

export function canCancelTask(senderUserId: string | undefined, targetUserIds: ReadonlySet<string>): boolean {
  return senderUserId !== undefined && targetUserIds.has(senderUserId);
}
