import type { MentionMatch } from "./mentions.js";
import type { ApiConfig } from "./multica-api.js";
import type { ReleaseApprovalMatch } from "./release-approval.js";
import type { ThreadStore } from "./thread-store.js";

interface SlackEventBase {
  routeId?: "review" | "bug" | "progress";
  routeTarget?: string;
  teamId: string;
  channelId: string;
  messageTs: string;
  threadTs: string;
  senderUserId?: string;
  text: string;
  hasPrUrl?: boolean;
  files?: unknown;
  filesTruncated?: boolean;
}
export interface SlackMentionEvent extends SlackEventBase {
  taskType?: "mention_review" | "bug_resolver" | "progress_update";
  senderType?: "human" | "bot";
  sourceBotId?: string;
  sourceAppId?: string;
  mention: MentionMatch;
  operation?: "dispatch" | "cancel";
}
export interface SlackReleaseApprovalEvent extends SlackEventBase {
  senderUserId: string;
  taskType: "release_approval";
  releaseApproval: ReleaseApprovalMatch;
  operation: "dispatch";
}
export type SlackThreadEvent = SlackMentionEvent | SlackReleaseApprovalEvent;
export interface ThreadRouterConfig extends ApiConfig {
  store: ThreadStore;
  dmDutyProjectId?: string;
  slackReactionToken?: string;
  slackBotUserId?: string;
  ownerSlackUserId?: string;
}
export interface ThreadState {
  version: 2;
  rootMessageKey: string;
  issueId?: string;
  creating: boolean;
  lastMessageTs?: string;
  ignoredThrough?: string;
  reactionMessages?: string[];
  reactionHistoryKnown?: boolean;
  cancellation?: CancellationState;
}
export interface ThreadRouteResult {
  action:
    | "created"
    | "comment_persisted"
    | "duplicate"
    | "cancelled"
    | "no_active_run"
    | "ignored";
  issueId?: string;
}

export interface CancellationState {
  messageTs: string;
  phase: "cancelling" | "cleaning" | "done";
  runIds?: string[];
  remainingMessages?: string[];
  outcome?: "cancelled" | "no_active_run" | "ignored";
}
