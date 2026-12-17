import { randomUUID } from "node:crypto";
import type { RelayConfig } from "./config.js";
import { digest, threadKey, STATE_TTL_SECONDS } from "./thread-router.js";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";
import { hasSecret } from "./secret-scan.js";
import { compareTimestamp } from "./cancellation.js";

export type Tier = "auto" | "semi" | "manual" | "fyi";
export type Status = "open" | "running" | "awaiting_approval" | "awaiting_owner" | "done" | "dismissed";
interface ChiefFile {
  id: string;
  name?: string;
  mimetype?: string;
  filetype?: string;
  size?: number;
  permalink?: string;
  url_private?: string;
  ownerDm?: boolean;
}
type Attachment = Partial<Record<"title" | "text" | "fallback" | "from_url" | "original_url" | "channel_id" | "ts", string>>;

export interface Source {
  entryType: "pr_review" | "mention" | "eyes" | "dm" | "release";
  channelId: string;
  messageTs: string;
  threadTs: string;
  requesterId: string;
  text: string;
  files?: ChiefFile[];
  attachments?: Attachment[];
  manualOnly: boolean;
  blocked?: boolean;
}
export interface LedgerItem extends Source {
  id: string;
  attachmentBlocked?: boolean;
  permalink: string;
  prUrls?: string[];
  tier: Tier;
  status: Status;
  dmChannelId?: string;
  dmMessageTs?: string;
  multicaIssueId?: string;
  summary: string;
  draftReply?: string;
  details?: string;
  notes: string[];
  createdAt: string;
  updatedAt: string;
  revision: number;
  executor: "chief" | "review";
  operationId: string;
  ownerMessage?: { channel: string; stamp: string };
  creating?: boolean;
  resultHash?: string;
  posting?: string;
  postedDetail?: string;
  replies?: string[];
  previousDraft?: string;
}
export const idPattern = /^[a-f0-9]{64}$/u;
export const tsPattern = /^\d+\.\d{1,6}$/u;

function metadataUrl(value: unknown, slackOnly = false): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  const slack = /(?:^|\.)slack\.com$/u.test(url.hostname);
  if (url.protocol !== "https:" || url.username || url.password || url.port || (slackOnly && !slack)) return;
  // Slack needs the root timestamp to locate a reply. Drop every other query and fragment.
  let link = url.origin + url.pathname;
  const channel = slack && /^\/archives\/([CG][A-Z0-9]+)\/p\d+\/?$/u.exec(url.pathname)?.[1];
  const thread = url.searchParams.get("thread_ts");
  if (channel && thread && tsPattern.test(thread)) {
    link += "?thread_ts=" + thread;
    if (url.searchParams.get("cid") === channel) link += "&cid=" + channel;
  }
  if (link.length <= 512) return link;
}

function clip(value: unknown, limit: number): string | undefined {
  if (typeof value === "string" && value) return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

function compactAttachment(raw: Record<string, unknown>): Attachment {
  const result: Attachment = {};
  let remaining = 2000;
  const fields = {
    channel_id: typeof raw.channel_id === "string" && /^[CG][A-Z0-9]{1,31}$/u.test(raw.channel_id) ? raw.channel_id : undefined,
    ts: typeof raw.ts === "string" && raw.ts.length <= 32 && tsPattern.test(raw.ts) ? raw.ts : undefined,
    from_url: metadataUrl(raw.from_url), original_url: metadataUrl(raw.original_url),
    title: clip(raw.title, 256), text: raw.text, fallback: raw.fallback,
  };
  for (const key of Object.keys(fields) as (keyof Attachment)[]) {
    const value = clip(fields[key], remaining);
    if (value) {
      result[key] = value;
      remaining -= value.length;
    }
  }
  return result;
}

const signed = /[?&#](?:amp;)?(?:sig(?:nature)?|x-(?:amz|goog)-(?:signature|credential)|auth|access_token|token|key-pair-id)=/iu;
export function unsafeOwnerText(text: string, c: RelayConfig) {
  return hasSecret(text, c) || signed.test(text);
}

export function messageContext(raw: { files?: unknown; attachments?: unknown }, c: RelayConfig):
  Pick<Source, "files" | "attachments" | "blocked"> {
  const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value)
    ? value.filter(v => v && typeof v === "object" && !Array.isArray(v)) : [];
  const rawFiles = rows(raw.files), rawAttachments = rows(raw.attachments);
  // Scan original strings before clipping, escaping or dropping excess rows.
  // Unfurls often repeat a signed URL in their free text, outside the dedicated URL fields.
  const unsafe = (row: Record<string, unknown>, keys: string[]) =>
    keys.some(key => typeof row[key] === "string" && (hasSecret(row[key], c) ||
      (!["permalink", "url_private", "from_url", "original_url"].includes(key) && signed.test(row[key]))));
  if (rawFiles.some(f => unsafe(f, ["id", "name", "mimetype", "mime", "filetype", "permalink", "url_private"])) ||
      rawAttachments.some(a => unsafe(a, ["title", "text", "fallback", "from_url", "original_url", "channel_id", "ts"])))
    return { blocked: true };
  const files: ChiefFile[] = [];
  for (const f of rawFiles) {
    if (typeof f.id !== "string" || !/^F[A-Z0-9]{1,63}$/u.test(f.id)) continue;
    files.push({ id: f.id, name: clip(f.name, 256), mimetype: clip(f.mimetype ?? f.mime, 128), filetype: clip(f.filetype, 32),
      size: typeof f.size === "number" && Number.isSafeInteger(f.size) && f.size >= 0 ? f.size : undefined,
      permalink: metadataUrl(f.permalink, true), url_private: metadataUrl(f.url_private, true) });
    if (files.length === 5) break;
  }
  const attachments = rawAttachments.slice(0, 5).map(compactAttachment).filter(a => Object.keys(a).length);
  const context = { ...(files.length ? { files } : {}), ...(attachments.length ? { attachments } : {}) };
  return hasSecret(JSON.stringify(context), c) ? { blocked: true } : context;
}

export const finished = (item: LedgerItem) => ["done", "dismissed"].includes(item.status);
export function chiefTarget(c: RelayConfig): string {
  const chief = c.chief!;
  return digest(JSON.stringify([c.teamId, c.ownerSlackUserId, chief.botUserId, chief.multicaApiBaseUrl,
    chief.multicaWorkspaceId, chief.multicaProjectId, chief.multicaAssigneeId,
    c.multicaWorkspaceId, c.multicaProjectId, c.multicaAssigneeId, c.multicaAssigneeType]));
}

export function blockSecret(item: LedgerItem): void {
  console.warn("chief_secret_blocked", { id: item.id });
  item.blocked = item.manualOnly = true;
  item.status = "awaiting_owner";
  item.tier = "manual";
  item.prUrls = [];
  item.files = item.attachments = undefined;
  item.summary = "检测到疑似凭据，内容已拦截。请手动处理。";
  item.draftReply = item.details = undefined;
}

const prUrl = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/u;

// Consume a whole Slack link (including its untrusted label) or a whole bare URL.
function* linkTargets(text: string, entryType: Source["entryType"]) {
  if (entryType === "release") {
    // Keep the release target visible even when five or more individual changes precede it.
    const version = /^[ \t]*(?:[•*-][ \t]*)?\*?版本[ \t]*PR[：:]\*?[ \t]*<([^<>\s|]+)\|[^>\r\n]+>[ \t]*$/mu.exec(text);
    if (version) yield version[1];
  }
  const links = /<([^<>\s|]+)(?:\|[^<>]*)?>|(?:^|[\s(（\[：:，,])(https?:\/\/[^\s<>，。；！？）]+)/gu;
  for (const [, target, bare] of text.matchAll(links)) {
    if (target) yield target;
    else if (bare.length <= 240) yield bare.replace(/[.,;)\]]+$/u, "");
  }
}

export function safePrUrls(source: string | string[], entryType: Source["entryType"]): string[] {
  const urls = new Set<string>();
  for (const url of typeof source === "string" ? linkTargets(source, entryType) : source) {
    // Bound five links plus their labels in one context element. Reject URL dot segments.
    if (typeof url !== "string" || url.length > 240 || !prUrl.test(url) || /\/\.{1,2}\//u.test(url)) continue;
    urls.add(url);
    if (urls.size === 5) break;
  }
  return [...urls];
}

function initialSummary(text: string): string {
  return text.replace(/<https?:\/\/[^<>|\s]+(?:\|([^<>]*))?>/gu, "$1")
    .replace(/<(?:@[A-Z0-9]+|!subteam\^[A-Z0-9]+)(?:\|[^<>]*)?>/gu, "")
    .replace(/[`*]/gu, "").replace(/[\u2500-\u257f]/gu, " ")
    .replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&")
    .split(/\r?\n/u).map(line => line.replace(/\s+/gu, " ").trim()).filter(Boolean).join("\n") || "查看原消息";
}

// Removing markup can join fragments into a credential. Check the exact preview before any state transition.
export function cardSummary(summary: string, c?: RelayConfig): string | undefined {
  const visible = summary.replace(/[`*~]|(?<!\w)_|_(?!\w)/gu, "");
  if (hasSecret(summary, c) || (visible !== summary && hasSecret(visible, c))) return;
  let text = "";
  for (const char of visible) {
    const escaped = char === "&" ? "&amp;" : char === "<" ? "&lt;" : char === ">" ? "&gt;" : char;
    if (text.length + escaped.length > 1800) {
      text += "…";
      break;
    }
    text += escaped;
  }
  if (!hasSecret(text, c)) return text;
}

export function newItem(id: string, source: Source, c?: RelayConfig): LedgerItem {
  const now = new Date().toISOString();
  const { channelId, messageTs, threadTs, entryType, manualOnly } = source;
  const review = entryType === "pr_review" || entryType === "release";
  const item: LedgerItem = {
    ...source, id, operationId: id, revision: 1, notes: [],
    permalink: `https://slack.com/archives/${channelId}/p${messageTs.replace(".", "")}?thread_ts=${threadTs}&cid=${channelId}`,
    tier: manualOnly ? "manual" : review ? "auto" : "semi",
    executor: review && !manualOnly ? "review" : "chief",
    status: manualOnly ? "awaiting_owner" : "open",
    summary: initialSummary(source.text), createdAt: now, updatedAt: now,
  };
  const unsafeText = hasSecret(source.text, c) || cardSummary(item.summary, c) === undefined;
  if (source.blocked || unsafeText) {
    // Only an attachment-only eyes block may yield to a separately authenticated Router event.
    if (entryType === "eyes" && source.blocked && !unsafeText) item.attachmentBlocked = true;
    item.text = "";
    blockSecret(item);
  } else {
    const chars = Array.from(item.summary);
    if (chars.length > 180) item.summary = chars.slice(0, 179).join("") + "…";
    item.prUrls = safePrUrls(source.text, entryType);
  }
  return item;
}

export interface ChiefResult {
  summary: string;
  details?: string;
  draftReply?: string;
  tier?: Tier;
  outcome?: "approved" | "blocked" | "not_review";
}

// Callback payloads never choose a Slack target, an executor or an arbitrary state.
export function applyResult(item: LedgerItem, result: ChiefResult, c?: RelayConfig): void {
  if (finished(item) || item.status !== "running") throw new Error("stale_result");
  if (cardSummary(result.summary, c) === undefined || [result.draftReply, result.details].some(s => s && hasSecret(s, c))) {
    blockSecret(item);
    return;
  }
  item.summary = result.summary;
  item.details = result.details;
  item.draftReply = result.draftReply;
  if (item.executor === "chief") {
    // A newly delivered PR must remain visible even when the request already linked five PRs.
    item.prUrls = safePrUrls([...safePrUrls(result.summary, "mention"), ...safePrUrls(result.details ?? "", "mention"),
      ...(item.prUrls ?? safePrUrls(item.text, item.entryType))], item.entryType);
  }
  if (item.manualOnly) {
    item.tier = "manual";
    item.status = "awaiting_owner";
  } else if (item.executor === "review") {
    item.status = result.outcome === "approved" ? "done" : "awaiting_owner";
    if (item.status !== "done") item.tier = "manual";
  } else {
    item.tier = result.tier === "fyi" || result.tier === "semi" ? result.tier : "manual";
    item.status = item.tier === "fyi" ? "done" : item.tier === "semi" ? "awaiting_approval" : "awaiting_owner";
  }
}

export type OwnerAction = "done" | "dismiss" | "revise" | "handoff";
export function applyAction(item: LedgerItem, action: OwnerAction, operationId: string, note?: string): void {
  if (finished(item)) throw new Error("closed_item");
  item.operationId = operationId;
  item.ownerMessage = undefined;
  item.revision++;
  item.resultHash = undefined;
  if (item.posting?.startsWith("detail_")) item.posting = undefined;
  if (action === "done" || action === "dismiss") {
    item.status = action === "done" ? "done" : "dismissed";
    return;
  }
  if (item.blocked || (note && hasSecret(note))) {
    blockSecret(item);
    return;
  }
  if (note) item.notes.push(note);
  item.executor = "chief";
  item.tier = item.manualOnly ? "manual" : "semi";
  item.status = "open";
  item.previousDraft = item.draftReply;
  item.multicaIssueId = item.details = item.draftReply = undefined;
  item.creating = false;
}

type OpenRow = Pick<LedgerItem, "id" | "entryType" | "summary" | "status" | "updatedAt" | "permalink">;
export class ChiefLedger {
  readonly prefix: string;
  constructor(readonly store: ThreadStore, scope: string) {
    this.prefix = `chief:ledger:${scope}:`;
  }

  static connect(c: RelayConfig, fetchImpl: typeof fetch): ChiefLedger {
    return new ChiefLedger(new UpstashThreadStore(c.kvRestApiUrl, c.kvRestApiToken, fetchImpl), chiefTarget(c));
  }

  async locked<T>(key: string, run: () => Promise<T>): Promise<T> {
    const lock = this.prefix + "lock:" + key;
    const owner = randomUUID();
    if (!await this.store.setIfAbsent(lock, owner, 90)) throw new Error("thread_lock_busy");
    try { return await run(); }
    finally { await this.store.releaseIfOwner(lock, owner); }
  }

  async get(id: string): Promise<LedgerItem | undefined> {
    if (!idPattern.test(id)) throw new Error("invalid_event");
    const raw = await this.store.get(this.prefix + id);
    if (!raw) return;
    const item = JSON.parse(raw) as LedgerItem;
    if (item.id !== id) throw new Error("invalid_thread_state");
    return item;
  }

  async save(item: LedgerItem): Promise<void> {
    if (!item.blocked) {
      const urls = safePrUrls(item.executor === "chief" && item.prUrls ? item.prUrls : item.text ?? "", item.entryType);
      if (item.prUrls || urls.length) item.prUrls = urls;
    }
    item.updatedAt = new Date().toISOString();
    await this.store.set(this.prefix + item.id, JSON.stringify(item), STATE_TTL_SECONDS);
  }

  private latestKey(source: Pick<Source, "channelId" | "threadTs">) {
    return this.prefix + "latest:" + digest(source.channelId + ":" + source.threadTs);
  }

  // The original message and its DM card share one chronological order, even across queue retries.
  async claimOwnerMessage(item: Pick<LedgerItem, "channelId" | "threadTs" | "id">, stamp: string) {
    const key = this.latestKey(item);
    return this.locked(key, async () => {
      const latest = await this.store.get(key);
      if (latest) {
        const [previous, id] = latest.split(":");
        const order = compareTimestamp(stamp, previous);
        if (order <= 0) return order === 0 && id === item.id;
      }
      await this.store.set(key, stamp + ":" + item.id, STATE_TTL_SECONDS);
      return true;
    });
  }

  async currentOwnerIssue(id: string, revision: string | null, issueId: string | null, c: RelayConfig) {
    const item = await this.get(id);
    if (!item?.ownerMessage || item.requesterId !== c.ownerSlackUserId || c.blockedSenderIds.has(item.requesterId) ||
        item.manualOnly || item.blocked || item.executor !== "chief" || item.status !== "running" ||
        String(item.revision) !== revision || item.multicaIssueId !== issueId) return false;
    const { channel, stamp } = item.ownerMessage;
    for (const room of [channel, item.channelId]) {
      if (c.blockedChannelIds.has(room) || (!room.startsWith("D") && !c.allowAllChannels && !c.allowedChannelIds.has(room)))
        return false;
    }
    return await this.store.get(this.latestKey(item)) === stamp + ":" + id;
  }

  reviewKey(source: { teamId: string; channelId: string; threadTs: string }): string {
    return this.prefix + "review:" + digest(threadKey(source));
  }

  async setReviewContext(key: string, id: string, rejected = false): Promise<void> {
    await this.locked(key, async () => {
      if (rejected && await this.store.get(key) !== id) return;
      await this.store.set(key, rejected ? "not_review" : id, STATE_TTL_SECONDS);
    });
  }

  async listOpen(): Promise<OpenRow[]> {
    const rows: OpenRow[] = JSON.parse(await this.store.get(this.prefix + "open") ?? "[]");
    return rows.filter(row => Date.parse(row.updatedAt) > Date.now() - STATE_TTL_SECONDS * 1000);
  }

  // Only the short read/modify/write of the personal index shares a lock across items.
  async index(item: LedgerItem): Promise<void> {
    await this.locked("open", async () => {
      const rows = (await this.listOpen()).filter(row => row.id !== item.id);
      const { id, entryType, summary, status, updatedAt, permalink } = item;
      if (!finished(item)) rows.unshift({ id, entryType, summary, status, updatedAt, permalink });
      await this.store.set(this.prefix + "open", JSON.stringify(rows), STATE_TTL_SECONDS);
    });
    if (item.dmChannelId && item.dmMessageTs) {
      await this.store.set(this.prefix + "dm:" + item.dmChannelId + ":" + item.dmMessageTs, item.id, STATE_TTL_SECONDS);
    }
  }
}
