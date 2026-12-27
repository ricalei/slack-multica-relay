import { randomUUID } from "node:crypto";
import { digest } from "./queue.js";
export { digest } from "./queue.js";
import {
  ApiError,
  threadScopeId,
  validateMappedIssue,
  createIssue,
  findIssue,
  createComment,
  findComment,
  getSlackReplyContext,
  getDutyIssue,
  getRecentDutyComments,
  getIssue,
  type ApiConfig,
  type SlackReplyContext,
} from "./multica-api.js";
import type { MentionMatch } from "./mentions.js";
import type { ReleaseApprovalMatch } from "./release-approval.js";
import {
  cancelThread,
  compareTimestamp,
  maxTimestamp,
  type CancellationState,
} from "./cancellation.js";
import { addSlackEyes } from "./reaction.js";
import { type ThreadStore } from "./thread-store.js";
import {
  DEFAULT_DUTY_PROJECT_ID,
  lookupDmFollowupBinding,
  setDmThreadThinkingStatus,
  updateDmFollowupCardVisual,
  type DmFollowupBinding,
} from "./dm-followup.js";
import { extractIssueDescriptionSummary, recentCommentSummaries } from "./dm-summary.js";
import {
  formatTaskTitle,
  formatTaskDescription,
  readTaskMessage,
  compactEvent,
} from "./task-presentation.js";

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
interface MessageState {
  phase: "writing" | "done" | "rejected";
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
export const STATE_TTL_SECONDS = 90 * 24 * 60 * 60;
export function threadKey(event: {
  teamId: string;
  channelId: string;
  threadTs: string;
  taskType?: string;
  releaseApproval?: { prUrl: string };
}): string {
  if (event.taskType === "release_approval") {
    if (!event.releaseApproval?.prUrl) throw new Error("invalid_thread_state");
    return `${event.teamId}:${event.channelId}:release_approval:${event.releaseApproval.prUrl}`;
  }
  return `${event.teamId}:${event.channelId}:${event.threadTs}`;
}
export function messageKey(event: SlackThreadEvent): string {
  return `${event.teamId}:${event.channelId}:${event.messageTs}`;
}

export function relayThreadKeys(config: ApiConfig, event: Parameters<typeof threadKey>[0]) {
  const scope = digest(`${config.multicaWorkspaceId}:${config.multicaProjectId}:${threadScopeId(config)}`);
  return { scope, key: `relay:${scope}:thread:${digest(threadKey(event))}` };
}

async function prefetchDutyContext(config: ThreadRouterConfig, mid: string, fetchImpl: typeof fetch) {
  const duty = { ...config, multicaProjectId: config.dmDutyProjectId ?? DEFAULT_DUTY_PROJECT_ID };
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), 2_500);
  const read = async () => {
    const issue = await getDutyIssue(duty, mid, fetchImpl, signal);
    if (!issue) return;
    const comments = await getRecentDutyComments(duty, mid, fetchImpl, signal);
    const summary = typeof issue.description === "string" ? extractIssueDescriptionSummary(issue.description, 700) : "";
    const recent = recentCommentSummaries(comments, 3, 820);
    const status = typeof issue.status === "string" && /^[a-z_-]{1,32}$/iu.test(issue.status) ? issue.status : "";
    if (!summary && !recent.length && !status) return;
    return [
      ...(status ? [`主单状态：${status}`] : []),
      ...(summary ? [`主单摘要：${summary}`] : []),
      ...recent.map((text, index) => `近期评论 ${index + 1}（新到旧）：${text}`),
    ].join("\n");
  };
  try {
    return await Promise.race([read(), new Promise<undefined>(resolve =>
      signal.addEventListener("abort", () => resolve(undefined), { once: true }))]);
  } catch {
    console.warn("[dm-followup] context_unavailable");
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function routeSlackThreadEvent(
  event: SlackThreadEvent,
  config: ThreadRouterConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ThreadRouteResult> {
  const { scope, key } = relayThreadKeys(config, event);
  const msgKey = `relay:${scope}:message:${digest(messageKey(event))}`;
  const lockKey = key + ":lock",
    owner = randomUUID();
  if (!(await config.store.setIfAbsent(lockKey, owner, 120)))
    throw new Error("thread_lock_busy");
  try {
    const raw = await config.store.get(key);
    let state: ThreadState;
    if (raw) {
      state = JSON.parse(raw) as ThreadState;
      if (
        state.version !== 2 ||
        typeof state.rootMessageKey !== "string" ||
        typeof state.creating !== "boolean"
      )
        throw new Error("invalid_thread_state");
    } else
      state = {
        version: 2,
        rootMessageKey: messageKey(event),
        creating: false,
      };
    const marker = `<!-- relay-thread:${scope}:${digest(threadKey(event))} -->`;
    const save = () =>
      config.store.set(key, JSON.stringify(state), STATE_TTL_SECONDS);
    if (event.operation === "cancel") {
      // Bug cancellation belongs to the original requester or the configured owner,
      // never to the mentioned Bot. Check before writing cancellation/ignored state.
      if (event.routeId === "bug" && (!event.senderUserId || event.senderUserId !== config.ownerSlackUserId)) {
        const issue = state.issueId
          ? await getIssue(config, state.issueId, fetchImpl)
          : await findIssue(config, marker, fetchImpl);
        let requester: string | undefined;
        if (issue) {
          if (!issue.description?.startsWith(marker + "\n")) throw new Error("invalid_issue_scope");
          requester = readTaskMessage(issue.description).senderUserId;
        } else {
          if (!state.creating) return { action: "ignored" };
          // The root envelope was frozen before POST. It proves ownership even
          // while a committed Issue is not yet discoverable, so cancellation
          // can persist its intent before later follow-ups reach the thread.
          const frozen = await config.store.get(`relay:${scope}:message:${digest(state.rootMessageKey)}:envelope`);
          if (!frozen) throw new Error("cancellation_pending");
          const original = JSON.parse(frozen)?.eventPayload;
          if (!original || original.routeId !== "bug" ||
            original.teamId !== event.teamId || original.channelId !== event.channelId ||
            original.threadTs !== event.threadTs || messageKey(original) !== state.rootMessageKey ||
            typeof original.senderUserId !== "string") throw new Error("invalid_thread_state");
          requester = original.senderUserId;
        }
        if (!requester || requester !== event.senderUserId)
          return { action: "ignored", issueId: issue?.id };
      }
      return await cancelThread(event, state, marker, config, save, fetchImpl);
    }
    if (state.cancellation && state.cancellation.phase !== "done") {
      state.ignoredThrough = maxTimestamp(
        state.ignoredThrough,
        event.messageTs,
      );
      await save();
      return { action: "ignored", issueId: state.issueId };
    }
    if (
      state.ignoredThrough &&
      compareTimestamp(event.messageTs, state.ignoredThrough) <= 0
    )
      return { action: "ignored", issueId: state.issueId };
    if (state.issueId) await validateMappedIssue(config, state.issueId, marker, fetchImpl);
    state.lastMessageTs = maxTimestamp(state.lastMessageTs, event.messageTs);
    // 保存触发消息，再尝试外部写入，取消恢复才能找到响应丢失的消息。
    state.reactionMessages ??= raw
      ? [state.rootMessageKey.split(":").at(-1)!]
      : [];
    if (!state.reactionMessages.includes(event.messageTs))
      state.reactionMessages.push(event.messageTs);
    await save();
    let activeFollowup: DmFollowupBinding | undefined;
    const finish = async (
      action: "created" | "comment_persisted" | "duplicate",
    ): Promise<ThreadRouteResult> => {
      if (
        (event.routeId === "bug" || (event.routeId === "progress" && Boolean(config.slackReactionToken))) &&
        action !== "duplicate"
      ) {
        try {
          if (!config.slackReactionToken || !config.slackBotUserId) throw new Error("missing_bot_identity");
          await addSlackEyes(config.slackReactionToken, event.teamId, config.slackBotUserId,
            event.channelId, event.messageTs, fetchImpl);
        } catch {
          // Receipt is best effort. Never retry completed task delivery for a reaction failure.
          console.warn("relay_bug_receipt", { eventId: digest(messageKey(event)), reason: "eyes_failed" });
        }
      }
      if (
        event.routeId === "progress" &&
        action !== "duplicate" &&
        config.slackReactionToken &&
        /^D[A-Z0-9]+$/u.test(event.channelId)
      ) {
        const dmToken = config.slackReactionToken;
        // Always re-read latest KV binding so concurrent Done/Archive clicks are never overwritten by stale envelopes.
        const binding =
          event.threadTs !== event.messageTs
            ? await lookupDmFollowupBinding(config.store, event.teamId, event.channelId, event.threadTs, event.senderUserId).catch(() => undefined)
            : undefined;
        const tasks: Promise<unknown>[] = [
          setDmThreadThinkingStatus(dmToken, event.channelId, event.threadTs, binding?.identifier ?? activeFollowup?.identifier ?? "", true, fetchImpl),
        ];
        if (binding && binding.cardStatus !== "done" && binding.cardStatus !== "archived") {
          const followersRaw = await config.store.get(`dm_followup_followers:${binding.multicaIssueId}`).catch(() => null);
          let otherFollowers: string[] = [];
          try {
            const parsed = followersRaw ? JSON.parse(followersRaw) : [];
            if (Array.isArray(parsed)) {
              otherFollowers = parsed.filter((u): u is string => typeof u === "string" && u !== binding.clickerId);
            }
          } catch {
            otherFollowers = [];
          }
          tasks.push(
            updateDmFollowupCardVisual(dmToken, binding, "thinking", otherFollowers, fetchImpl).catch(() => {
              console.warn("[dm-followup] thinking_card_update_failed");
            }),
          );
        }
        await Promise.allSettled(tasks);
      }
      return { action, issueId: state.issueId };
    };
    const prepare = async (descriptionMarker: string, followup: boolean): Promise<string> => {
      const preparedKey = msgKey + ":envelope";
      const previous = await config.store.get(preparedKey);
      let envelope: { eventPayload: SlackThreadEvent; replyContext: SlackReplyContext; followupContext?: DmFollowupBinding; dutyContext?: string };
      if (previous) {
        envelope = JSON.parse(previous);
      } else {
        const followupContext =
          event.routeId === "progress" && event.threadTs !== event.messageTs
            ? await lookupDmFollowupBinding(config.store, event.teamId, event.channelId, event.threadTs, event.senderUserId)
            : undefined;
        const [replyContext, dutyContext] = await Promise.all([
          getSlackReplyContext(config, fetchImpl),
          followupContext ? prefetchDutyContext(config, followupContext.multicaIssueId, fetchImpl) : undefined,
        ]);
        envelope = {
          eventPayload: compactEvent(event),
          replyContext,
          ...(followupContext ? { followupContext } : {}),
          ...(dutyContext ? { dutyContext } : {}),
        };
      }
      if (envelope.followupContext) activeFollowup = envelope.followupContext;
      // Freeze the event, not its role as an Issue or comment: a rejected first
      // create can be overtaken by a follow-up before it is retried.
      const description = formatTaskDescription(envelope.eventPayload, descriptionMarker, followup,
        envelope.replyContext, envelope.followupContext, envelope.dutyContext);
      if (!previous)
        await config.store.set(preparedKey, JSON.stringify(envelope), 24 * 60 * 60);
      return description;
    };
    if (!state.issueId) {
      // Recover by immutable description marker before any write. A POST whose
      // result is unknown must never be repeated blindly.
      const existing = await findIssue(config, marker, fetchImpl);
      if (existing) {
        state.issueId = existing.id;
        if (!raw) {
          const original = readTaskMessage(existing.description!);
          if (threadKey(original) !== threadKey(event))
            throw new Error("invalid_thread_state");
          state.rootMessageKey = `${original.teamId}:${original.channelId}:${original.messageTs}`;
          if (!state.reactionMessages!.includes(original.messageTs))
            state.reactionMessages!.push(original.messageTs);
        }
      } else {
        if (state.creating) throw new Error("ambiguous_issue_create");
        const description = await prepare(marker, false);
        state.rootMessageKey = messageKey(event);
        state.creating = true;
        await config.store.set(key, JSON.stringify(state), STATE_TTL_SECONDS);
        try {
          const created = await createIssue(
            config,
            formatTaskTitle(event, scope),
            description,
            fetchImpl,
          );
          state.issueId = created.id;
          state.reactionHistoryKnown = true;
        } catch (error) {
          // Definite request rejection permits a later retry; 5xx/transport or
          // malformed success may have committed, so retain the write intent.
          if (
            error instanceof ApiError &&
            error.status >= 400 &&
            error.status < 500
          ) {
            state.creating = false;
            await config.store.set(
              key,
              JSON.stringify(state),
              STATE_TTL_SECONDS,
            );
          }
          throw error;
        }
      }
      state.creating = false;
      await config.store.set(key, JSON.stringify(state), STATE_TTL_SECONDS);
    }
    const previous = await config.store.get(msgKey);
    if (previous && (JSON.parse(previous) as MessageState).phase === "done")
      return await finish("duplicate");
    if (messageKey(event) === state.rootMessageKey) {
      await config.store.set(
        msgKey,
        JSON.stringify({ phase: "done" }),
        STATE_TTL_SECONDS,
      );
      return await finish("created");
    }
    const messageMarker = `<!-- relay-message:${digest(messageKey(event))} -->`;
    const existingComment = await findComment(
      config,
      state.issueId,
      messageMarker,
      fetchImpl,
    );
    if (!existingComment) {
      if (
        previous &&
        (JSON.parse(previous) as MessageState).phase === "writing"
      )
        throw new Error("ambiguous_comment_create");
      const description = await prepare(messageMarker, true);
      await config.store.set(
        msgKey,
        JSON.stringify({ phase: "writing" }),
        STATE_TTL_SECONDS,
      );
      try {
        await createComment(
          config,
          state.issueId,
          description,
          fetchImpl,
        );
      } catch (error) {
        // Do not clear ambiguous writes. Explicit rejections are retried by
        // the queue after storing a non-writing phase.
        if (
          error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500
        )
          await config.store.set(
            msgKey,
            JSON.stringify({ phase: "rejected" }),
            STATE_TTL_SECONDS,
          );
        throw error;
      }
    }
    await config.store.set(
      msgKey,
      JSON.stringify({ phase: "done" }),
      STATE_TTL_SECONDS,
    );
    return await finish("comment_persisted");
  } finally {
    await config.store.releaseIfOwner(lockKey, owner);
  }
}
