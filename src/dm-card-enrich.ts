import {
  DM_THREAD_TTL_SECONDS, dmFollowupThreadKey, loadDmFollowupRuntime, lookupDmFollowupBinding,
  readDmFollowupSnapshot, type DmFollowupBinding, type DmFollowupRuntime,
} from "./dm-followup.js";
import { loadDmFollowers, updateDmFollowupCardVisual } from "./dm-followup-card.js";
import { getDutyIssue, getRecentDutyComments, type ApiConfig } from "./multica-api.js";
import { extractLatestCommentSummary } from "./dm-summary.js";
import { relayThreadKeys } from "./thread-router.js";

function active(binding: DmFollowupBinding | undefined, mid: string): binding is DmFollowupBinding {
  return !!binding && binding.multicaIssueId === mid && binding.cardStatus !== "done" && binding.cardStatus !== "archived";
}

async function enrich(
  data: Record<string, unknown>, runtime: DmFollowupRuntime, progress?: ApiConfig,
): Promise<"ignored" | "unchanged" | "enriched"> {
  const { teamId, dmChannelId, dmMessageTs, clickerId, multicaIssueId } = data;
  const { store, multica, botToken, fetchImpl } = runtime;
  if (!store?.setIfUnchanged || !multica || !botToken || typeof teamId !== "string" || teamId !== runtime.teamId ||
      typeof dmChannelId !== "string" || typeof dmMessageTs !== "string" || typeof clickerId !== "string" ||
      typeof multicaIssueId !== "string" || runtime.blockedSenderIds.has(clickerId) ||
      (!runtime.allowAllSenders && !runtime.allowedSenderIds.has(clickerId))) return "ignored";

  const args = [store, teamId, dmChannelId, dmMessageTs, clickerId] as const;
  const first = await lookupDmFollowupBinding(...args);
  if (!active(first, multicaIssueId) || (first.sourceChannelId && (runtime.blockedChannelIds.has(first.sourceChannelId) ||
      (!runtime.allowAllChannels && !runtime.allowedChannelIds.has(first.sourceChannelId))))) return "ignored";

  const signal = AbortSignal.timeout(5_000);
  if (!await getDutyIssue(multica, multicaIssueId, fetchImpl, signal)) return "ignored";
  const summary = extractLatestCommentSummary(await getRecentDutyComments(multica, multicaIssueId, fetchImpl, signal));
  if (!summary || summary === first.summary || first.summary?.includes(summary)) return "unchanged";

  // Progress and enrichment share one QStash flow. A late delivery after a reply must not
  // reset the visual-only thinking header, which Python clears directly in Slack.
  const thread = { teamId, channelId: dmChannelId, threadTs: dmMessageTs };
  if (progress && first.cardStatus !== "thinking" && await store.get(relayThreadKeys(progress, thread).key)) return "unchanged";

  const followers = await loadDmFollowers(store, multicaIssueId);
  const snapshot = await readDmFollowupSnapshot(...args);
  if (!snapshot || !active(snapshot.binding, multicaIssueId)) return "ignored";
  const latest = snapshot.binding;
  if (latest.summary !== first.summary) return "unchanged";
  const key = dmFollowupThreadKey(teamId, dmChannelId, dmMessageTs);
  const next = JSON.stringify({ ...latest, summary });
  if (!await store.setIfUnchanged(key, snapshot.raw, next, DM_THREAD_TTL_SECONDS)) return "unchanged";

  const peers = followers.filter(id => id !== clickerId);
  const visible = await lookupDmFollowupBinding(...args);
  if (!active(visible, multicaIssueId) || visible.summary !== summary) return "ignored";
  try {
    await updateDmFollowupCardVisual(botToken, visible, visible.cardStatus ?? "following", peers, fetchImpl);
  } catch (error) {
    // Let QStash retry a failed paint without rolling back a concurrent user action.
    await store.setIfUnchanged(key, next, snapshot.raw, DM_THREAD_TTL_SECONDS);
    throw error;
  }
  // A click can finish while chat.update is in flight. Restore the newer header if ours arrived last.
  const after = await lookupDmFollowupBinding(...args);
  if (after?.multicaIssueId === multicaIssueId && after.cardStatus && after.cardStatus !== visible.cardStatus)
    await updateDmFollowupCardVisual(botToken, after, after.cardStatus, peers, fetchImpl);
  return "enriched";
}

export async function handleDmCardEnrich(
  data: Record<string, unknown>, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch, progress?: ApiConfig,
): Promise<Response> {
  try {
    const action = await enrich(data, loadDmFollowupRuntime(env, fetchImpl), progress);
    return Response.json({ action });
  } catch {
    console.warn("[dm-followup] enrichment_failed");
    return Response.json({ error: "dm_enrichment_failed", retryable: true }, { status: 503 });
  }
}
