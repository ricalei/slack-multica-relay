import type { RelayConfig } from "./config.js";
import { type ChiefLedger, type LedgerItem, getChiefIssue, tsPattern, unsafeOwnerText } from "./chief-ledger.js";
import { compareTimestamp } from "./cancellation.js";
import { digest } from "./thread-router.js";

// Only authenticated channel messages opt in at ingress. Older ledger rows have no provenance.
export function replyHash(item: LedgerItem, c: RelayConfig): string | undefined {
  const { channelId, threadTs, messageTs, draftReply, threadReply } = item;
  if (!threadReply || threadReply === "sending" || item.blocked || item.manualOnly !== false ||
      item.executor !== "chief" || item.entryType !== "mention" || !item.resultHash ||
      !["awaiting_approval", "awaiting_owner"].includes(item.status) ||
      !/^[CG][A-Z0-9]+$/u.test(channelId) || c.blockedChannelIds.has(channelId) ||
      (!c.allowAllChannels && !c.allowedChannelIds.has(channelId)) || c.blockedSenderIds.has(item.requesterId) ||
      !tsPattern.test(threadTs) || !tsPattern.test(messageTs) || compareTimestamp(threadTs, messageTs) > 0 ||
      item.id !== digest([c.teamId, channelId, messageTs].join(":")) ||
      !draftReply?.trim() || draftReply.length > 2900 || unsafeOwnerText(draftReply, c) ||
      /(?:<|&lt;)[@!#]|\p{Bidi_Control}|(?:^|[^\w@])@(?:channel|here|everyone)\b/iu.test(draftReply)) return;
  const hash = digest(draftReply);
  if (threadReply === "eligible") return hash;
  if ("failedRevision" in threadReply) return threadReply.failedRevision < item.revision ? hash : undefined;
  if (threadReply.sentRevision < item.revision && threadReply.sentDraftHash !== hash) return hash;
}

// Bind the confirmed preview to both the original thread and its specific Owner card.
export function previewKey(item: LedgerItem, hash: string) {
  return digest(JSON.stringify([item.id, item.revision, hash, item.channelId, item.threadTs, item.dmChannelId, item.dmMessageTs]));
}

// The caller holds the item lock. Linearize the send with new instructions and cancellations
// on the same thread, but release that lock before contacting Slack.
export async function reserveReply(c: RelayConfig, ledger: ChiefLedger, item: LedgerItem, automatic: boolean,
  fetchImpl: typeof fetch) {
  if (!item.multicaIssueId || (await getChiefIssue(c, item.multicaIssueId, fetchImpl)).terminal) return false;
  return ledger.locked(ledger.latestKey(item), async () => {
    if (automatic && (item.autoReplyRevision !== item.revision || !await ledger.isLatestOwnerMessage(item))) return false;
    item.replyPreview = undefined;
    item.threadReply = "sending";
    await ledger.save(item);
    return true;
  });
}
