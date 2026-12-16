import { randomUUID } from "node:crypto";
import type { RelayConfig } from "./config.js";
import { digest, threadKey, STATE_TTL_SECONDS } from "./thread-router.js";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";
import { hasSecret } from "./secret-scan.js";

export type Tier = "auto" | "semi" | "manual" | "fyi";
export type Status = "open" | "running" | "awaiting_approval" | "awaiting_owner" | "done" | "dismissed";
export interface Source {
  entryType: "pr_review" | "mention" | "eyes" | "dm" | "release";
  channelId: string;
  messageTs: string;
  threadTs: string;
  requesterId: string;
  text: string;
  manualOnly: boolean;
  blocked?: boolean;
}
export interface LedgerItem extends Source {
  id: string;
  permalink: string;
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
  creating?: boolean;
  resultHash?: string;
  posting?: string;
  postedDetail?: string;
  replies?: string[];
  previousDraft?: string;
}
export const idPattern = /^[a-f0-9]{64}$/u;
export const tsPattern = /^\d+\.\d{1,6}$/u;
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
  item.summary = "检测到疑似凭据，内容已拦截。请手动处理。";
  item.draftReply = item.details = undefined;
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
    summary: source.text.slice(0, 180) || "查看原消息", createdAt: now, updatedAt: now,
  };
  if (source.blocked || hasSecret(source.text, c)) {
    item.text = "";
    blockSecret(item);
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
  if ([result.summary, result.draftReply, result.details].some(s => s && hasSecret(s, c))) {
    blockSecret(item);
    return;
  }
  item.summary = result.summary;
  item.details = result.details;
  item.draftReply = result.draftReply;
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
    item.updatedAt = new Date().toISOString();
    await this.store.set(this.prefix + item.id, JSON.stringify(item), STATE_TTL_SECONDS);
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
