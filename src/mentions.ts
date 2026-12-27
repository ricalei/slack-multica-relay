export type MentionType = 'user' | 'subteam';

export interface MentionMatch {
  type: MentionType;
  id: string;
}

const USER_MENTION = /<@([A-Z0-9]+)(?:\|[^>]+)?>/gu;
const SUBTEAM_MENTION = /<!subteam\^([A-Z0-9]+)(?:\|[^>]+)?>/gu;
const GITHUB_PR_URL_MATCH =
  /(?:^|[\s<(（\[：:，,])(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*(?:\/[^\s<>|)）\],;!?，。；！？?#]*)?)(?=[.?#\s<>|)）\],;!?，。；！？]|$)/gu;
const STRICT_GITHUB_PR_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*(?:[/?#]|$)/u;
const MAX_BLOCK_DEPTH = 10;
const MAX_BLOCK_NODES = 500;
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
  const normalized = text.replace(/<([^<>\s|]+)\|[^<>]*>/gu, '<$1>');
  for (const match of normalized.matchAll(GITHUB_PR_URL_MATCH)) {
    const candidate = match[1];
    if (candidate && !/\/\.{1,2}(?:\/|$)/u.test(candidate)) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isGitHubPrUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 2048) return false;
  const pathPart = value.split(/[?#]/u)[0] ?? '';
  if (!STRICT_GITHUB_PR_URL.test(value) || /\/\.{1,2}(?:\/|$)/u.test(pathPart) || !URL.canParse(value)) return false;
  const parsed = new URL(value);
  return parsed.protocol === 'https:' && parsed.hostname === 'github.com' && !parsed.username && !parsed.password && !parsed.port;
}

function hasGitHubPrUrlInBlocks(blocks: unknown, budget: { remaining: number }, depth = 0): boolean {
  if (!Array.isArray(blocks) || depth > MAX_BLOCK_DEPTH || budget.remaining <= 0) return false;
  for (const item of blocks) {
    if (hasGitHubPrUrlInNode(item, budget, depth)) return true;
    if (budget.remaining <= 0) return false;
  }
  return false;
}

function hasGitHubPrUrlInNode(node: unknown, budget: { remaining: number }, depth: number): boolean {
  if (depth > MAX_BLOCK_DEPTH || budget.remaining <= 0) return false;
  budget.remaining -= 1;
  if (!isRecord(node)) return false;
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'link' || type === 'button') return isGitHubPrUrl(node.url);
  if (type === 'text' || type === 'mrkdwn' || type === 'plain_text' || type === 'raw_text') {
    return typeof node.text === 'string' && hasGitHubPrUrl(node.text);
  }
  if (isRecord(node.text) && hasGitHubPrUrlInNode(node.text, budget, depth + 1)) return true;
  if (isRecord(node.accessory) && hasGitHubPrUrlInNode(node.accessory, budget, depth + 1)) return true;
  if (Array.isArray(node.elements) && hasGitHubPrUrlInBlocks(node.elements, budget, depth + 1)) return true;
  if (Array.isArray(node.fields) && hasGitHubPrUrlInBlocks(node.fields, budget, depth + 1)) return true;
  if (Array.isArray(node.rows)) {
    for (const row of node.rows) {
      if (budget.remaining <= 0) return false;
      budget.remaining -= 1;
      if (Array.isArray(row) && hasGitHubPrUrlInBlocks(row, budget, depth + 1)) return true;
    }
  }
  return false;
}

function hasGitHubPrUrlInAttachments(attachments: unknown, budget: { remaining: number }): boolean {
  if (!Array.isArray(attachments) || budget.remaining <= 0) return false;
  for (const attachment of attachments) {
    if (budget.remaining <= 0) return false;
    budget.remaining -= 1;
    if (!isRecord(attachment)) continue;
    if (isGitHubPrUrl(attachment.from_url) || isGitHubPrUrl(attachment.original_url) || isGitHubPrUrl(attachment.title_link)) {
      return true;
    }
    if (
      (typeof attachment.text === 'string' && hasGitHubPrUrl(attachment.text)) ||
      (typeof attachment.fallback === 'string' && hasGitHubPrUrl(attachment.fallback)) ||
      (typeof attachment.pretext === 'string' && hasGitHubPrUrl(attachment.pretext))
    ) {
      return true;
    }
    if (Array.isArray(attachment.fields)) {
      for (const field of attachment.fields) {
        if (budget.remaining <= 0) return false;
        budget.remaining -= 1;
        if (isRecord(field) && typeof field.value === 'string' && hasGitHubPrUrl(field.value)) return true;
      }
    }
    if (Array.isArray(attachment.actions)) {
      for (const action of attachment.actions) {
        if (budget.remaining <= 0) return false;
        budget.remaining -= 1;
        if (isRecord(action) && isGitHubPrUrl(action.url)) return true;
      }
    }
    if (Array.isArray(attachment.blocks) && hasGitHubPrUrlInBlocks(attachment.blocks, budget, 1)) return true;
  }
  return false;
}

export function hasGitHubPrUrlInMessage(message: unknown): boolean {
  if (!isRecord(message)) return false;
  if (typeof message.text === 'string' && hasGitHubPrUrl(message.text)) return true;
  const budget = { remaining: MAX_BLOCK_NODES };
  return hasGitHubPrUrlInBlocks(message.blocks, budget) || hasGitHubPrUrlInAttachments(message.attachments, budget);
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
  messageTs?: string;
  threadTs?: string;
  senderUserId?: string;
  sourceBotId?: string;
  sourceAppId?: string;
  text: string;
  hasPrUrl?: boolean;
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
    && (value.hasPrUrl === undefined || value.hasPrUrl === true)
    && (value.operation === undefined || value.operation === 'dispatch')
  );
}

export function isBotMessageAdmitted(
  event: BotAdmissionEvent,
  config: BotAdmissionPolicy,
): boolean {
  const explicitAppBotAllowed =
    (event.sourceBotId !== undefined && config.allowedBotIds.has(event.sourceBotId))
    || (event.sourceAppId !== undefined && config.allowedAppIds.has(event.sourceAppId));
  const isTopLevelMessage =
    event.messageTs !== undefined
    && event.threadTs !== undefined
    && event.threadTs === event.messageTs;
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
        || (event.senderUserId === config.progressRoute?.botUserId
          && (!explicitAppBotAllowed || !isTopLevelMessage))
        || config.blockedSenderIds.has(event.senderUserId)))
    || isBotReportMessage(event.text)
    || (!hasGitHubPrUrl(event.text) && event.hasPrUrl !== true)
    || !findTargetMention(event.text, config.targetUserIds, config.targetSubteamIds)
  )
    return false;
  const userProxyAllowed =
    config.allowUserProxyBots
    && event.senderUserId !== undefined
    && config.userProxyAllowedSenderIds.has(event.senderUserId);
  const appBotAllowed =
    explicitAppBotAllowed
    || (event.sourceBotId !== undefined && config.allowAllBots)
    || (event.sourceAppId !== undefined && config.allowAllApps);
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
  blocks?: unknown;
  attachments?: unknown;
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
