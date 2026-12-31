import { createHmac } from "node:crypto";
import type { RelayConfig } from "./config.js";
import { ChiefLedger, applyAction, chiefTarget, finished, idPattern, messageContext, newItem, tsPattern, unsafeOwnerText,
  closeChiefIssue, deliverChiefRound, recoverChiefIssue, type LedgerItem, type OwnerAction, type Source } from "./chief-ledger.js";
import { openOwnerDm, recoverParent, sendThreadReply, setThreadStatus, showThreadStatus, syncCard } from "./chief-dm.js";
import { enqueue } from "./queue.js";
import { addSlackEyes } from "./reaction.js";
import { isBotReportMessage, isBotMessageAdmitted, extractBotIdentity, hasGitHubPrUrl, hasGitHubPrUrlInMessage, isSupportedMessage, isUserId, findTargetMention, isCancelCommand } from "./mentions.js";
import { digest, messageKey, type SlackThreadEvent, type ThreadRouteResult } from "./thread-router.js";
import { compareTimestamp } from "./cancellation.js";
import { hasSecret } from "./secret-scan.js";

const ignored = () => Response.json({ action: "ignored" });
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const ts = (v: unknown): v is string => typeof v === "string" && tsPattern.test(v);
const direct = (v: unknown): v is string => typeof v === "string" && /^D[A-Z0-9]+$/u.test(v);
const messageId = (c: RelayConfig, channel: string, stamp: string) => digest([c.teamId, channel, stamp].join(":"));

// A blocked sender never gets a card. An unknown bot may produce a manual card only.
export function canLogBot(e: SlackThreadEvent, c: RelayConfig) {
  if (!c.chief || e.routeId !== "review" || e.taskType === "release_approval" || e.senderType !== "bot" ||
      e.teamId !== c.teamId || e.operation === "cancel" || !/^[CG]/u.test(e.channelId) ||
      (!c.allowAllChannels && !c.allowedChannelIds.has(e.channelId)) || c.blockedChannelIds.has(e.channelId) ||
      e.senderUserId === c.ownerSlackUserId || e.senderUserId === c.chief.botUserId ||
      (e.senderUserId && (e.senderUserId === c.progressRoute?.botUserId || c.blockedSenderIds.has(e.senderUserId))) ||
      (e.sourceBotId && (c.blockedBotIds.has(e.sourceBotId) || e.sourceBotId === c.releaseApprovalBotId)) ||
      (e.sourceAppId && (c.blockedAppIds.has(e.sourceAppId) || e.sourceAppId === c.releaseApprovalAppId)) ||
      isBotReportMessage(e.text)) return false;
  return !!findTargetMention(e.text, c.targetUserIds, c.targetSubteamIds);
}

export function tagPersonal(event: SlackThreadEvent, body: Record<string, unknown>, c: RelayConfig) {
  const raw = record(body.event) ? body.event : {};
  // Router keeps its compact file contract. Only Chief consumes the extra context.
  const context = event.operation === "cancel" || event.taskType === "release_approval" ? {} : messageContext(raw, c);
  const hasPrUrl = event.hasPrUrl === true || hasGitHubPrUrl(event.text) || hasGitHubPrUrlInMessage(raw);
  if (hasSecret(event.text, c) || hasSecret(JSON.stringify(event.files ?? []), c) ||
      (context.blocked && event.threadTs === event.messageTs && !hasPrUrl)) {
    return { routeId: "chief", target: chiefTarget(c), teamId: event.teamId, user: c.ownerSlackUserId,
      kind: "redacted", channel: event.channelId, stamp: event.messageTs, thread: event.threadTs,
      requester: event.senderUserId, channelType: raw.channel_type };
  }
  return { ...event, chiefTarget: chiefTarget(c), channelType: raw.channel_type,
    ...(hasPrUrl && !hasGitHubPrUrl(event.text) ? { hasPrUrl: true } : {}),
    ...(context.blocked ? { files: undefined, chiefContext: { blocked: true } }
      : context.files || context.attachments ? { chiefContext: context } : {}),
    external: body.is_ext_shared_channel === true ||
      [raw.user_team, raw.source_team, raw.team].some(t => t !== undefined && t !== c.teamId) };
}

type Tagged = SlackThreadEvent & { chiefTarget?: string; channelType?: string; external?: boolean;
  chiefContext?: ReturnType<typeof messageContext> };
export function personalAdmitted(event: Tagged, c: RelayConfig): boolean {
  if (event.chiefTarget !== undefined && (!c.chief || event.routeId !== "review" || event.chiefTarget !== chiefTarget(c))) return false;
  // A pre-cutover Owner dispatch must never launch Bug alongside Chief. Keep the original cancellation path.
  if (c.chief && event.routeId === "bug" && event.senderUserId === c.ownerSlackUserId &&
      !direct(event.channelId) && event.operation !== "cancel") return false;
  if (!c.chief || event.routeId === "progress" || event.routeId === "bug") return true;
  return /^C[A-Z0-9]+$/u.test(event.channelId) && !["im", "mpim"].includes(event.channelType ?? "") ||
    /^G[A-Z0-9]+$/u.test(event.channelId) && event.channelType === "group";
}

function skipDm(reason: string) {
  console.info("chief_skip", { kind: "dm", reason });
  return ignored();
}

export function beforeDeadline(fetchImpl: typeof fetch, deadline: number): typeof fetch {
  return (url, init = {}) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new DOMException("deadline", "TimeoutError");
    const signal = AbortSignal.timeout(remaining);
    return fetchImpl(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal });
  };
}

async function resolveOwnerDm(c: RelayConfig, fetchImpl: typeof fetch) {
  const key = "chief:dm:owner:" + digest([c.teamId, c.chief!.botUserId, c.ownerSlackUserId].join(":"));
  // Bind the cached room to this installation. A substituted D ID must not authorize a private conversation.
  const signed = (id: string) => id + ":" + createHmac("sha256", c.signingSecret).update(key + ":" + id).digest("hex");
  // Unlike ordinary thread state, only an explicit Redis null is a miss and SET must acknowledge the write.
  async function command(args: string[]) {
    const response = await fetchImpl(c.kvRestApiUrl, {
      method: "POST", redirect: "error", body: JSON.stringify(args),
      headers: { authorization: "Bearer " + c.kvRestApiToken, "content-type": "application/json" },
    });
    if (!response.ok) throw new Error("dm_cache_unavailable");
    const body: unknown = await response.json();
    if (!record(body) || body.error !== undefined) throw new Error("dm_cache_unavailable");
    return body.result;
  }
  const cached = await command(["GET", key]);
  if (cached !== null) {
    const id = typeof cached === "string" && cached.split(":")[0];
    if (!direct(id) || cached !== signed(id)) throw new Error("invalid_dm_cache");
    return id;
  }
  const id = await openOwnerDm(c, fetchImpl);
  if (await command(["SET", key, signed(id), "EX", "86400"]) !== "OK") throw new Error("dm_cache_unavailable");
  return id;
}

export function allowedChannel(channel: unknown, type: unknown, c: RelayConfig): channel is string {
  return typeof channel === "string" && /^[CG][A-Z0-9]+$/u.test(channel) &&
    type !== "im" && type !== "mpim" && (!channel.startsWith("G") || type === "group") &&
    (c.allowAllChannels || c.allowedChannelIds.has(channel)) && !c.blockedChannelIds.has(channel);
}

export async function acceptPersonal(body: Record<string, unknown>, e: Record<string, unknown>, c: RelayConfig,
  start: number, fetchImpl: typeof fetch): Promise<Response | undefined> {
  const owner = c.ownerSlackUserId, bot = c.chief!.botUserId;
  const base = { routeId: "chief", target: chiefTarget(c), teamId: c.teamId, user: owner };
  if (e.type === "reaction_added") {
    if (e.user !== owner || body.team_id !== c.teamId || e.reaction !== "eyes" ||
        !record(e.item) || e.item.type !== "message" || !ts(e.item.ts) || typeof e.item.channel !== "string" ||
        !/^[CDG][A-Z0-9]+$/u.test(e.item.channel) || c.blockedChannelIds.has(e.item.channel)) return ignored();
    const key = "eyes:" + messageId(c, e.item.channel, e.item.ts);
    return enqueue({ ...base, kind: "eyes", channel: e.item.channel, stamp: e.item.ts }, key, key, c, start, fetchImpl);
  }
  const channel = e.channel;
  const addressed = typeof e.text === "string" && findTargetMention(e.text, new Set([bot]), new Set());
  const dm = direct(channel);
  let publish = fetchImpl;
  if (dm) {
    const auths = Array.isArray(body.authorizations) ? body.authorizations : [];
    const authorized = auths.some(a =>
      record(a) && a.is_bot === true && a.user_id === bot && (!a.team_id || a.team_id === c.teamId));
    if (body.team_id !== c.teamId || (e.channel_type && e.channel_type !== "im")) return skipDm("invalid_context");
    // Authorized non-Owner DMs still pass through the shared Bug admission check.
    if (e.user !== owner) return authorized ? undefined : skipDm("missing_bot_auth");
    if (e.type !== "message" || !isSupportedMessage(e) || !ts(e.ts) ||
        (e.thread_ts !== undefined && !ts(e.thread_ts)) || c.blockedChannelIds.has(channel)) return skipDm("invalid_message");
    if (!authorized) {
      // Slack can expose only the User installation when both installations subscribe to message.im.
      if (!auths.some(a => record(a) && a.is_bot === false && a.user_id === owner &&
          (a.team_id === undefined || a.team_id === c.teamId))) return skipDm("missing_owner_auth");
      try {
        const room = await resolveOwnerDm(c, beforeDeadline(fetchImpl, start + 1500));
        if (e.channel !== room) return skipDm("room_mismatch");
      } catch (error) {
        return skipDm(error instanceof Error && error.name === "TimeoutError" ? "lookup_timeout" : "lookup_failed");
      }
      publish = beforeDeadline(fetchImpl, start + 2600);
    }
  } else {
    if (typeof channel === "string" && channel.startsWith("D")) return skipDm("invalid_channel");
    if (addressed && e.user !== owner) return; // The primary handler checks for a separate channel mention.
    if (!addressed) {
      if (e.channel_type === "im" || e.channel_type === "mpim" ||
          (typeof channel === "string" && channel.startsWith("G") && e.channel_type !== "group")) return ignored();
      return;
    }
    if (body.team_id !== c.teamId || !allowedChannel(channel, e.channel_type, c) ||
        !isSupportedMessage(e) || !ts(e.ts) || (e.thread_ts !== undefined && !ts(e.thread_ts))) return ignored();
  }
  if (c.blockedSenderIds.has(owner) || [e.user_team, e.team, e.source_team].some(t => t !== undefined && t !== c.teamId))
    return ignored();
  const thread = e.thread_ts ?? e.ts;
  const key = dm ? "dm:" + messageId(c, channel, e.ts) : [c.teamId, channel, e.ts].join(":");
  const flow = dm ? "dm:" + channel : "chief:" + messageId(c, channel, thread);
  const message = { ...base, channel, stamp: e.ts, thread, bot,
    external: body.is_ext_shared_channel === true, ...(e.channel_type === "group" ? { channelType: "group" } : {}) };
  if (!dm && thread !== e.ts && isCancelCommand(String(e.text), new Set([bot]), new Set(), c.cancelKeywords)) {
    // Only a permitted Bug sender can cancel both routes. Chief revocation never requires Bug access.
    if ((c.bugRoute?.allowAllSenders ?? c.allowAllSenders) ||
        (c.bugRoute?.allowedSenderIds ?? c.allowedSenderIds).has(owner)) return;
    return enqueue({ ...message, kind: "owner_cancel" }, key, flow, c, start, publish);
  }
  const context = messageContext(e, c);
  return enqueue({ ...message, kind: dm ? "dm" : "owner_mention",
    ...(context.blocked || unsafeOwnerText(String(e.text), c) ? { text: "", blocked: true } : { text: e.text, ...context }) },
    key, flow, c, start, publish);
}

async function slackRead(token: string, method: string, params: Record<string, string>, fetchImpl: typeof fetch) {
  const response = await fetchImpl("https://slack.com/api/" + method + "?" + new URLSearchParams(params), {
    headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error("slack_unavailable");
  const body: unknown = await response.json();
  if (!record(body) || body.ok !== true) {
    console.warn("slack_read_failed", {
      method,
      error: record(body) && typeof body.error === "string" && /^[a-z0-9_-]{1,64}$/iu.test(body.error)
        ? body.error
        : "unknown",
    });
    return;
  }
  return body;
}

async function internal(c: RelayConfig, user: unknown, fetchImpl: typeof fetch) {
  if (!isUserId(user)) return false;
  if (user === c.ownerSlackUserId) return true;
  const profile = (await slackRead(c.chief!.botToken, "users.info", { user }, fetchImpl))?.user;
  return record(profile) && profile.id === user && profile.team_id === c.teamId && !profile.deleted &&
    !profile.is_bot && !profile.is_stranger && !profile.is_restricted && !profile.is_ultra_restricted;
}

async function readMessage(c: RelayConfig, channel: string, stamp: string, fetchImpl: typeof fetch) {
  const reply = await slackRead(c.slackReactionToken, "reactions.get", { channel, timestamp: stamp }, fetchImpl);
  const message = reply?.message;
  if (reply?.channel === channel && record(message) && message.ts === stamp &&
      (typeof message.text === "string" || Array.isArray(message.blocks) || Array.isArray(message.attachments))) return message;
}

async function reviewInThread(c: RelayConfig, ledger: ChiefLedger, channelId: string, threadTs: string, fetchImpl: typeof fetch) {
  const context = await ledger.store.get(ledger.reviewKey({ teamId: c.teamId, channelId, threadTs }));
  return context ? idPattern.test(context) : hasGitHubPrUrlInMessage(await readMessage(c, channelId, threadTs, fetchImpl));
}

type OwnerTrigger = { channel: string; stamp: string; input?: "text" | "note" };

type Round = Pick<Source, "files" | "attachments"> & { trigger?: OwnerTrigger; note?: string };

export async function startChief(c: RelayConfig, ledger: ChiefLedger, item: LedgerItem, fetchImpl: typeof fetch,
  round: Round = {}) {
  const { id, revision, entryType, requesterId, permalink, text, files, attachments, notes, summary, manualOnly } = item;
  if (item.status !== "open") return;
  await recoverChiefIssue(c, ledger, item, fetchImpl);
  const { trigger } = round;
  // Only the signed message for this operation can identify a current instruction. Never inherit it on handoff.
  const ownerInput = requesterId === c.ownerSlackUserId && !manualOnly ? trigger?.input : undefined;
  item.ownerMessage = ownerInput && trigger ? { channel: trigger.channel, stamp: trigger.stamp } : undefined;
  if (ownerInput === "text" && entryType === "mention" && item.threadReply === "eligible") item.autoReplyRevision = revision;
  const identity = { id, revision, entryType, requesterId, ownerInput, manualOnly };
  const payload = item.multicaIssueId
    ? { ...identity, note: round.note ?? "", files: round.files, attachments: round.attachments }
    : { ...identity, permalink, text: text.slice(0, 8000), files, attachments, notes: notes.slice(-5), summary };
  await deliverChiefRound(c, ledger, item, fetchImpl, payload);
}

type Dispatch = () => Promise<ThreadRouteResult>;
async function deliver(c: RelayConfig, ledger: ChiefLedger, item: LedgerItem, fetchImpl: typeof fetch,
  dispatch?: Dispatch, round: Round = {}) {
  const { trigger } = round;
  let result: ThreadRouteResult = { action: "duplicate", issueId: item.multicaIssueId };
  const starting = item.status === "open" || !item.dmMessageTs;
  try {
    if (item.status === "open" && item.executor === "review") {
      if (!dispatch) throw new Error("invalid_event");
      result = await dispatch();
      item.multicaIssueId = result.issueId;
      item.status = !result.issueId || result.action === "ignored" ? "awaiting_owner" : "running";
      await ledger.save(item);
    } else if (item.status === "open") {
      const action = item.multicaIssueId ? "comment_persisted" : "created";
      await startChief(c, ledger, item, fetchImpl, round);
      result = { action, issueId: item.multicaIssueId };
    }
  } catch (error) {
    // Surface the open item even when the downstream write is ambiguous.
    await syncCard(c, ledger, item, fetchImpl);
    throw error;
  }
  const receipt = trigger && item.status === "running" && item.deliveredRevision === item.revision &&
    item.eyesRevision !== item.revision
    ? addSlackEyes(c.chief!.botToken, c.teamId, c.chief!.botUserId, trigger.channel, trigger.stamp, fetchImpl)
      .then(() => true, () => { console.warn("chief_eyes_failed"); return false; })
    : undefined;
  const [, acknowledged] = await Promise.all([syncCard(c, ledger, item, fetchImpl), receipt]);
  if (acknowledged) {
    item.eyesRevision = item.revision;
    await ledger.save(item);
  }
  if (starting && item.status === "running") await showThreadStatus(c, item, fetchImpl);
  return result;
}

export async function deliverReviewOrChief(event: Tagged, c: RelayConfig, fetchImpl: typeof fetch, dispatch: Dispatch) {
  const ledger = ChiefLedger.connect(c, fetchImpl);
  const id = digest(messageKey(event));
  const reviewKey = ledger.reviewKey(event);
  if (event.operation === "cancel") {
    const result = await dispatch();
    if (result.action !== "cancelled" || !result.issueId) return result;
    const active = await ledger.store.get(reviewKey);
    if (active && idPattern.test(active)) await ledger.locked(active, async () => {
      const item = await ledger.get(active);
      if (!item || item.executor !== "review" || item.multicaIssueId !== result.issueId ||
          compareTimestamp(item.messageTs, event.messageTs) >= 0) return;
      if (item.operationId !== id) {
        if (item.status !== "running") return;
        applyAction(item, "dismiss", id);
        await ledger.save(item);
      }
      await syncCard(c, ledger, item, fetchImpl);
    });
    return result;
  }
  // A retry of the original event cannot supply the note or files of a newer pending round.
  const deliverOriginal = (item: LedgerItem) => item.status === "open" && item.operationId !== id
    ? { action: "ignored" } as const : deliver(c, ledger, item, fetchImpl, dispatch);
  return ledger.locked(id, async () => {
    let item = await ledger.get(id);
    const release = event.taskType === "release_approval";
    const bot = !release && event.senderType === "bot";
    const { channelId, messageTs, threadTs, text } = event;
    if (!item || (item.entryType === "eyes" && (!item.blocked || item.attachmentBlocked))) {
      const trusted = release || (!event.external && (bot
        ? isBotMessageAdmitted(event, c)
        : await internal(c, event.senderUserId, fetchImpl)));
      let review = release || hasGitHubPrUrl(text) || event.hasPrUrl === true;
      if (!review && threadTs !== messageTs && trusted) {
        review = await reviewInThread(c, ledger, channelId, threadTs, fetchImpl);
      }
      if (item && (!review || !trusted)) return deliverOriginal(item);
      const context = event.chiefContext?.blocked ? { blocked: true } : messageContext(event.chiefContext ?? {}, c);
      // A blocked unfurl must not cancel a trusted PR or re-review with an independently safe body.
      const next = newItem(id, { entryType: release ? "release" : review ? "pr_review" : "mention",
        requesterId: event.senderUserId ?? (bot && (event.sourceBotId ?? event.sourceAppId) || "unknown"),
        threadReply: trusted && !bot && !review && event.external === false ? "eligible" : undefined,
        channelId, messageTs, threadTs, text, manualOnly: !trusted, ...(trusted && review && context.blocked ? {} : context) }, c);
      if (item) {
        // Acknowledging an eyes card cannot cancel a separately authorized Router task.
        if (finished(item)) {
          const result = await dispatch();
          if (result.issueId) await ledger.setReviewContext(reviewKey, id);
          item.entryType = next.entryType;
          item.executor = next.executor;
          item.multicaIssueId = result.issueId;
          await ledger.save(item);
          await syncCard(c, ledger, item, fetchImpl);
          return result;
        }
        if (item.executor === "chief" && item.status === "running" && item.dmChannelId && item.dmMessageTs)
          await setThreadStatus(c, item.dmChannelId, item.dmMessageTs, "", undefined, fetchImpl);
        next.dmMessageTs = item.dmMessageTs;
        next.dmChannelId = item.dmChannelId;
        next.posting = item.posting;
        next.revision = item.revision + 1;
      }
      item = next;
      await ledger.save(item);
    }
    if (item.executor === "review" && item.status === "open") await ledger.setReviewContext(reviewKey, id);
    return deliverOriginal(item);
  });
}

type ActionJob = Pick<LedgerItem, "id" | "revision"> & { kind: "action"; channel: string; stamp: string } &
  ({ action: OwnerAction; note?: string } | { action: "send"; draftHash: string });

export function validAction(data: Record<string, unknown>): data is Record<string, unknown> & ActionJob {
  if (data.kind !== "action" || typeof data.id !== "string" || !idPattern.test(data.id) ||
      !Number.isSafeInteger(data.revision) || Number(data.revision) < 1 ||
      !direct(data.channel) || !ts(data.stamp) || typeof data.action !== "string") return false;
  if (data.action === "send") return typeof data.draftHash === "string" && idPattern.test(data.draftHash) && data.note === undefined;
  return data.draftHash === undefined && ["done", "dismiss", "revise", "handoff"].includes(data.action) &&
    (data.action === "revise" ? typeof data.note === "string" && !!data.note.trim() && data.note.length <= 2000
      : data.note === undefined);
}

async function handleAction(c: RelayConfig, ledger: ChiefLedger, data: ActionJob,
  operationId: string, fetchImpl: typeof fetch) {
  return ledger.locked(data.id, async () => {
    const item = await ledger.get(data.id);
    if (!item || c.blockedSenderIds.has(item.requesterId) || item.dmChannelId !== data.channel || item.dmMessageTs !== data.stamp) return ignored();
    if (data.action === "send") {
      if (item.revision !== data.revision || finished(item)) return ignored();
      return sendThreadReply(c, ledger, item, data.draftHash, fetchImpl);
    }
    if (item.operationId !== operationId) {
      if (item.revision !== data.revision || finished(item)) return ignored();
      if (item.creating) {
        try { await recoverChiefIssue(c, ledger, item, fetchImpl); }
        catch (error) {
          if (data.action !== "done" && data.action !== "dismiss") throw error;
          console.warn("chief_close_failed");
        }
      }
      if (data.note && hasSecret(data.note, c)) item.blocked = true;
      applyAction(item, data.action, operationId, data.note);
      await ledger.save(item);
      if (finished(item) || item.blocked) await showThreadStatus(c, item, fetchImpl);
    }
    const [result] = await Promise.all([deliver(c, ledger, item, fetchImpl, undefined, { note: data.note }),
      closeChiefIssue(c, item, fetchImpl)]);
    return Response.json(result);
  });
}

async function runPersonal(data: Record<string, unknown>, c: RelayConfig, fetchImpl: typeof fetch) {
  const ledger = ChiefLedger.connect(c, fetchImpl);
  if (validAction(data)) return handleAction(c, ledger, data, digest(JSON.stringify(data)), fetchImpl);
  const { kind, stamp, channel, thread, text } = data;
  if (!ts(stamp) || typeof channel !== "string" || !/^[CDG][A-Z0-9]+$/u.test(channel) ||
      c.blockedChannelIds.has(channel)) return ignored();
  const id = messageId(c, channel, stamp);
  if (kind === "owner_cancel" && data.bot === c.chief!.botUserId && ts(thread) && allowedChannel(channel, data.channelType, c)) {
    await ledger.claimOwnerMessage({ channelId: channel, threadTs: thread, id: "cancel" }, stamp);
    return ignored();
  }
  let source: Source;
  let trigger: OwnerTrigger | undefined;
  if ((kind === "dm" || kind === "owner_mention") && data.bot === c.chief!.botUserId && ts(thread) && typeof text === "string") {
    if (kind === "dm" && !direct(channel)) return ignored();
    if (kind === "owner_mention" && (!allowedChannel(channel, data.channelType, c) ||
        (data.blocked !== true && !findTargetMention(text, new Set([c.chief!.botUserId]), new Set())))) return ignored();
    const context = messageContext(data, c);
    const blocked = data.blocked === true || context.blocked === true || unsafeOwnerText(text, c);
    // If this reply already started its own item, a later root must not adopt it on retry.
    if (kind === "dm" && thread !== stamp && (await ledger.get(id))?.entryType !== "dm") {
      const root = await ledger.store.get(ledger.prefix + "dm:" + channel + ":" + thread)
        ?? await recoverParent(c, channel, thread, fetchImpl);
      const parent = root ?? messageId(c, channel, thread);
      const response = await ledger.locked(parent, async () => {
        const item = await ledger.get(parent);
        if (root && item && item.dmChannelId === channel && !item.dmMessageTs && item.posting === "chief_" + parent) {
          item.dmMessageTs = thread;
          item.posting = undefined;
          await ledger.save(item);
        }
        if (!item || !((item.dmChannelId === channel && item.dmMessageTs === thread) ||
            (item.entryType === "dm" && item.channelId === channel && item.messageTs === thread))) return root ? ignored() : undefined;
        const incoming = context.files?.map(file => ({ ...file, ownerDm: true }));
        const note = text.slice(0, 2000);
        if (item.operationId !== id) {
          if (item.replies?.includes(id) || finished(item)) return ignored();
          if (item.requesterId === c.ownerSlackUserId && !await ledger.claimOwnerMessage(item, stamp)) return ignored();
          if (item.creating) await recoverChiefIssue(c, ledger, item, fetchImpl);
          (item.replies ??= []).push(id);
          if (blocked) item.blocked = true;
          if (incoming) item.files = [...incoming, ...item.files ?? []].slice(0, 5);
          if (context.attachments) item.attachments = [...context.attachments, ...item.attachments ?? []].slice(0, 5);
          applyAction(item, "revise", id, note);
          await ledger.save(item);
          if (item.blocked) await showThreadStatus(c, item, fetchImpl);
        }
        return Response.json(await deliver(c, ledger, item, fetchImpl, undefined,
          { note, files: incoming, attachments: context.attachments,
            trigger: { channel, stamp, input: text.trim() && text.length <= 2000 ? "note" : undefined } }));
      });
      if (response) return response;
    }
    trigger = { channel, stamp, input: text.trim() && text.length <= 8000 ? "text" : undefined };
    source = { entryType: kind === "dm" ? "dm" : "mention", requesterId: c.ownerSlackUserId, channelId: channel, messageTs: stamp,
      threadTs: thread, text, manualOnly: false, ...context, blocked,
      threadReply: kind === "owner_mention" && data.external === false ? "eligible" : undefined };
  } else if (kind === "redacted" && !channel.startsWith("D") && ts(thread) &&
      (channel.startsWith("C") || data.channelType === "group") && data.channelType !== "mpim" && data.channelType !== "im") {
    source = { entryType: "mention", channelId: channel, messageTs: stamp, threadTs: thread,
      requesterId: isUserId(data.requester) ? data.requester : "unknown", manualOnly: true, text: "", blocked: true };
  } else if (kind === "eyes") {
    const existing = await ledger.get(id);
    if (existing && existing.entryType !== "eyes") return ignored();
    const msg = await readMessage(c, channel, stamp, fetchImpl);
    const user = msg?.user;
    const bot = extractBotIdentity(msg ?? {});
    if ((isUserId(user) && c.blockedSenderIds.has(user)) ||
        (bot.botId && c.blockedBotIds.has(bot.botId)) || (bot.appId && c.blockedAppIds.has(bot.appId))) return ignored();
    const msgText = typeof msg?.text === "string" ? msg.text : "";
    // A reaction can arrive first. Only the signed message may dispatch an Owner command.
    if (msg && user === c.ownerSlackUserId && !bot.isBot &&
        (direct(channel) ? channel === await openOwnerDm(c, fetchImpl) :
          (c.allowAllChannels || c.allowedChannelIds.has(channel)) &&
          findTargetMention(msgText, new Set([c.chief!.botUserId]), new Set()))) return ignored();
    // Never create a competing Chief issue while awaiting an independently signed PR mention.
    const reviewCandidate = !!msg && !direct(channel) &&
      !!findTargetMention(msgText, c.targetUserIds, c.targetSubteamIds) &&
      (hasGitHubPrUrlInMessage(msg) || (ts(msg.thread_ts) && msg.thread_ts !== stamp &&
        await reviewInThread(c, ledger, channel, msg.thread_ts, fetchImpl)));
    source = { entryType: "eyes", requesterId: isUserId(user) ? user : "unknown",
      channelId: channel, messageTs: stamp, threadTs: ts(msg?.thread_ts) ? msg.thread_ts : stamp,
      text: msg ? msgText : "无法读取被关注的消息，请检查权限。",
      ...messageContext(msg ?? {}, c),
      manualOnly: !msg || bot.isBot || reviewCandidate || !await internal(c, user, fetchImpl) };
  } else return ignored();
  return ledger.locked(id, async () => {
    let item = await ledger.get(id);
    if (trigger && item?.entryType === "eyes" && item.requesterId === "unknown" && !item.blocked &&
        item.status === "awaiting_owner" && !item.multicaIssueId) {
      const { dmMessageTs, dmChannelId, posting, revision } = item;
      item = { ...newItem(id, source, c), dmMessageTs, dmChannelId, posting, revision: revision + 1 };
    }
    item ??= newItem(id, source, c);
    if (item.entryType !== source.entryType || item.operationId !== id) return ignored();
    if (trigger && !await ledger.claimOwnerMessage(item, stamp)) return ignored();
    await ledger.save(item);
    return Response.json(await deliver(c, ledger, item, fetchImpl, undefined, { trigger }));
  });
}

export async function consumePersonal(data: Record<string, unknown>, c: RelayConfig, fetchImpl: typeof fetch) {
  if (!c.chief || data.user !== c.ownerSlackUserId || data.teamId !== c.teamId ||
      data.target !== chiefTarget(c) || c.blockedSenderIds.has(c.ownerSlackUserId)) return ignored();
  try {
    const deadline = AbortSignal.timeout(45000);
    return await runPersonal(data, c, (input, init = {}) => fetchImpl(input, { ...init,
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline }));
  } catch {
    console.warn("chief_delivery_failed");
    return Response.json({ error: "chief_delivery_failed" }, { status: 503 });
  }
}
