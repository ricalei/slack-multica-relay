import type { ApiConfig } from "./multica-api.js";
import type { QueueTarget } from "./queue.js";
import type { ThreadStore } from "./thread-store.js";

export type DmCardStatus = "following" | "thinking" | "done" | "archived";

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
