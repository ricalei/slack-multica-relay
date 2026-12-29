import type { DmCardStatus, DmFollowupBinding, DmFollowupRuntime } from "./dm-followup-contract.js";
import type { ThreadStore } from "./thread-store.js";

export const DM_CARD_ACTION_PREFIX = "fintech_dm_card";
export type { DmCardStatus } from "./dm-followup-contract.js";

const DEFAULT_MULTICA_WEB_BASE = "https://multica.devops.moego.dev/finance/issues";
const DM_THREAD_TTL_SECONDS = 90 * 24 * 60 * 60;
const DM_CHANNEL_ID_RE = /^D[A-Z0-9]+$/u;
const TS_RE = /^\d+\.\d{1,6}$/u;
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/u;
const SLACK_TEAM_ID_RE = /^[TE][A-Z0-9]+$/u;
const MULTICA_ID_RE = /^[0-9a-fA-F-]{8,64}$/u;

const STATUS_META: Record<DmCardStatus, { icon: string; label: string }> = {
  following: { icon: "🔵", label: "正在跟进" },
  thinking: { icon: "⏳", label: "正在思考" },
  done: { icon: "✅", label: "Done" },
  archived: { icon: "📦", label: "Archive" },
};

export const escapeMrkdwn = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function clipText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  const chars = Array.from(clean);
  return chars.length <= maxChars ? clean : `${chars.slice(0, maxChars - 1).join("")}…`;
}

export async function loadDmFollowers(store: ThreadStore, mid: string): Promise<string[]> {
  const raw = await store.get(`dm_followup_followers:${mid}`);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === "string" && SLACK_USER_ID_RE.test(u)) : [];
  } catch {
    return [];
  }
}

/** Strip noisy machine prefixes like `[Backend] BE-ORDER-O205055663-MISSING-ENTRY · ` for readable DM cards. */
export function cleanFollowupTitle(raw: string): string {
  const oneLine = raw.replace(/\s+/gu, " ").trim();
  const stripped = oneLine
    .replace(/^(?:\[(?:Backend|BFF|Sentry)\]\s*)+/iu, "")
    .replace(/^(?:BE|BFF|SENTRY)-[A-Z0-9_.-]{3,64}\s*[·•:\-|—–]\s*/u, "")
    .trim();
  const best = stripped || oneLine;
  const chars = Array.from(best);
  return chars.length <= 96 ? best : `${chars.slice(0, 95).join("")}…`;
}

export function buildDmFollowupCard(opts: {
  multicaIssueId: string;
  identifier: string;
  title: string;
  summary?: string;
  cardStatus: DmCardStatus;
  otherFollowers?: string[];
  sourcePermalink?: string;
}): { text: string; blocks: Record<string, unknown>[] } {
  const ident = opts.identifier || "FIN";
  const issueUrl = `${DEFAULT_MULTICA_WEB_BASE}/${opts.multicaIssueId}`;
  const { icon, label } = STATUS_META[opts.cardStatus];
  const cleanTitle = cleanFollowupTitle(opts.title || ident);
  const heading = `${icon} *${label}*  \`${escapeMrkdwn(ident)}\``;
  const peers = (opts.otherFollowers ?? []).filter((u) => SLACK_USER_ID_RE.test(u));
  const peerLine = peers.length ? `\n👥 协同跟进：${peers.slice(0, 6).map((u) => `<@${u}>`).join(" ")}` : "";
  const summary = clipText(opts.summary ?? "", 200);
  const summaryLine = summary ? `\n> ${escapeMrkdwn(summary)}` : "";
  const body = `${heading}\n${escapeMrkdwn(cleanTitle)}${summaryLine}${peerLine}`;

  const links = [`<${issueUrl}|📋 打开 Multica 原单>`];
  if (opts.sourcePermalink) links.push(`<${opts.sourcePermalink}|🔗 查看原消息>`);
  const footer =
    opts.cardStatus === "following" || opts.cardStatus === "thinking"
      ? `${links.join(" · ")} · 直接在卡片下回复即可对话`
      : links.join(" · ");

  const finished = opts.cardStatus === "done" || opts.cardStatus === "archived";
  const actionVal = JSON.stringify({ mid: opts.multicaIssueId });
  const actionsBlock = finished
    ? []
    : [
        {
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: `${DM_CARD_ACTION_PREFIX}:done`,
              text: { type: "plain_text", text: "Done", emoji: true },
              value: actionVal,
            },
            {
              type: "button",
              action_id: `${DM_CARD_ACTION_PREFIX}:archive`,
              text: { type: "plain_text", text: "Archive", emoji: true },
              value: actionVal,
            },
          ],
        },
      ];

  return {
    text: `${icon} ${label} · ${ident} · ${cleanTitle}`,
    blocks: [
      { type: "section", block_id: `dm_followup_${opts.multicaIssueId}`, text: { type: "mrkdwn", text: body } },
      { type: "context", elements: [{ type: "mrkdwn", text: footer }] },
      ...actionsBlock,
      { type: "divider" },
    ],
  };
}

export async function setDmThreadThinkingStatus(
  botToken: string,
  channelId: string,
  threadTs: string,
  identifier: string,
  active: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!botToken || !DM_CHANNEL_ID_RE.test(channelId) || !TS_RE.test(threadTs)) return;
  const label = identifier ? `${identifier} ` : "";
  const body: Record<string, unknown> = active
    ? {
        channel_id: channelId,
        thread_ts: threadTs,
        status: `正在阅读 ${label}上下文并分析…`.slice(0, 120),
        loading_messages: [
          `正在读取 ${label}主单最新进展…`,
          "正在核对上下文与历史结论…",
          "正在整理回复…",
        ],
      }
    : { channel_id: channelId, thread_ts: threadTs, status: "" };
  try {
    await fetchImpl("https://slack.com/api/assistant.threads.setStatus", {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${botToken}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(900),
    });
  } catch {
    console.warn("[dm-followup] set_thread_status_failed");
  }
}

export async function updateDmFollowupCardVisual(
  botToken: string,
  binding: DmFollowupBinding,
  cardStatus: DmCardStatus,
  otherFollowers: string[] = [],
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1_000,
): Promise<void> {
  if (!botToken || !DM_CHANNEL_ID_RE.test(binding.dmChannelId) || !TS_RE.test(binding.dmMessageTs)) return;
  const card = buildDmFollowupCard({
    multicaIssueId: binding.multicaIssueId,
    identifier: binding.identifier,
    title: binding.title,
    summary: binding.summary,
    cardStatus,
    otherFollowers,
    sourcePermalink: binding.sourcePermalink,
  });
  const resp = await fetchImpl("https://slack.com/api/chat.update", {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${botToken}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      channel: binding.dmChannelId,
      ts: binding.dmMessageTs,
      text: card.text,
      blocks: card.blocks,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`slack_chat.update_http_${resp.status}`);
  const data = (await resp.json()) as Record<string, unknown>;
  if (!data.ok) throw new Error(`slack_chat.update_error:${String(data.error ?? "unknown")}`);
}

export interface DmCardActionPayload {
  type?: string;
  team?: { id?: string };
  user?: { id?: string };
  channel?: { id?: string };
  message?: { ts?: string };
  container?: { message_ts?: string };
  actions?: Array<{ action_id?: string; value?: string }>;
}

export async function handleDmCardAction(
  payload: DmCardActionPayload,
  runtime: DmFollowupRuntime,
  lookupBinding: (teamId: string, channelId: string, messageTs: string, userId: string) =>
    Promise<{ raw: string; binding: DmFollowupBinding } | undefined>,
  threadKeyFn: (teamId: string, channelId: string, messageTs: string) => string,
  loadFollowersFn: (mid: string) => Promise<string[]>,
): Promise<Response> {
  const actionId = payload.actions?.[0]?.action_id ?? "";
  const op = actionId === `${DM_CARD_ACTION_PREFIX}:done` ? "done" : actionId === `${DM_CARD_ACTION_PREFIX}:archive` ? "archived" : null;
  if (payload.type !== "block_actions" || !op) return Response.json({ error: "unsupported_action" }, { status: 400 });

  const teamId = payload.team?.id?.trim() ?? "";
  const userId = payload.user?.id?.trim() ?? "";
  const channelId = payload.channel?.id?.trim() ?? "";
  const messageTs = payload.message?.ts?.trim() || payload.container?.message_ts?.trim() || "";
  if (!runtime.teamId || !SLACK_TEAM_ID_RE.test(runtime.teamId)) return Response.json({ error: "dm_followup_not_configured" }, { status: 503 });
  if (!teamId || teamId !== runtime.teamId) return Response.json({ error: "forbidden_team" }, { status: 403 });
  if (!runtime.botToken || !runtime.store || !SLACK_USER_ID_RE.test(userId) || runtime.blockedSenderIds.has(userId)) {
    return new Response("", { status: 200 });
  }
  if (!DM_CHANNEL_ID_RE.test(channelId) || !TS_RE.test(messageTs)) return new Response("", { status: 200 });

  try {
    const read = () => lookupBinding(teamId, channelId, messageTs, userId);
    const initial = await read();
    if (!initial) return new Response("", { status: 200 });
    const { binding } = initial;

    // Verify optional payload mid matches bound issue (defense in depth).
    try {
      const rawVal = payload.actions?.[0]?.value;
      if (rawVal) {
        const parsed = JSON.parse(rawVal) as { mid?: unknown };
        if (typeof parsed.mid === "string" && MULTICA_ID_RE.test(parsed.mid) && parsed.mid !== binding.multicaIssueId) {
          return new Response("", { status: 200 });
        }
      }
    } catch {
      return new Response("", { status: 200 });
    }

    const followers = await loadFollowersFn(binding.multicaIssueId).catch(() => [] as string[]);
    const otherFollowers = followers.filter((u) => u !== userId);
    if (binding.cardStatus === "done" || binding.cardStatus === "archived") {
      if (binding.cardStatus === op) {
        await updateDmFollowupCardVisual(runtime.botToken, binding, op, otherFollowers, runtime.fetchImpl, 1_000).catch(() => {});
      }
      return new Response("", { status: 200 });
    }

    const key = threadKeyFn(teamId, channelId, messageTs);
    let nextBinding: DmFollowupBinding = { ...binding, cardStatus: op };
    const store = runtime.store;
    if (store.setIfUnchanged) {
      if (!await store.setIfUnchanged(key, initial.raw, JSON.stringify(nextBinding), DM_THREAD_TTL_SECONDS)) {
        // An enrichment may have landed during the followers read. Preserve its summary on close.
        const latest = await read();
        if (!latest || latest.binding.multicaIssueId !== binding.multicaIssueId ||
            latest.binding.cardStatus === "done" || latest.binding.cardStatus === "archived")
          return new Response("", { status: 200 });
        nextBinding = { ...latest.binding, cardStatus: op };
        if (!await store.setIfUnchanged(key, latest.raw, JSON.stringify(nextBinding), DM_THREAD_TTL_SECONDS))
          return new Response("", { status: 200 });
      }
    } else {
      await store.set(key, JSON.stringify(nextBinding), DM_THREAD_TTL_SECONDS);
    }
    const cardKey = `dm_followup_card:${userId}:${binding.multicaIssueId}`;

    const closeReceiptIfOwned = async () => {
      const curRaw = await runtime.store!.get(cardKey);
      if (!curRaw) return;
      try {
        const cur = JSON.parse(curRaw) as { dmChannelId?: string; dmMessageTs?: string };
        if (cur.dmChannelId === channelId && cur.dmMessageTs === messageTs) {
          await runtime.store!.set(cardKey, JSON.stringify({ closed: true, status: op, dmChannelId: channelId, dmMessageTs: messageTs }), 60);
        }
      } catch {
        // Ignore corrupted receipt.
      }
    };

    await Promise.allSettled([
      closeReceiptIfOwned(),
      updateDmFollowupCardVisual(runtime.botToken, nextBinding, op, otherFollowers, runtime.fetchImpl, 1_200),
      setDmThreadThinkingStatus(runtime.botToken, channelId, messageTs, binding.identifier, false, runtime.fetchImpl),
    ]);
  } catch (err) {
    console.error("[dm-followup] card_action_failed", err);
  }
  return new Response("", { status: 200 });
}
