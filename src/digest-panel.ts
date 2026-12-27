import { createHash, randomUUID } from "node:crypto";
import { verifySlackSignature } from "./signature.js";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";
import { SENTRY_ACTION_PREFIX } from "./sentry-api.js";
import { REVIEW_FORWARD_ACTION_PREFIX } from "./review-forward-format.js";
import { makePanelActionBlockId, saveEphemeralPanelBlocks } from "./digest-panel-store.js";

export {
  applyEphemeralPanelUpdate,
  makePanelActionBlockId,
  PANEL_ACTION_BLOCK_PREFIX,
  parsePanelActionBlockId,
} from "./digest-panel-store.js";

export const DIGEST_PANEL_ACTION_PREFIX = "fintech_digest_panel";
export const DIGEST_PANEL_CLOSE_ACTION_ID = "fintech_digest_panel_close";

const DEFAULT_SENTRY_ORG = "moego-ey";
const DEFAULT_MULTICA_WEB_BASE = "https://multica.devops.moego.dev/finance";
const MAX_BODY_BYTES = 256 * 1024;
const MAX_PANEL_ITEMS = 5;
const MAX_PRS_PER_ITEM = 5;
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/u;
const SENTRY_ID_RE = /^[1-9][0-9]{0,19}$/;
const MULTICA_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
const FIN_IDENT_RE = /^FIN-[1-9][0-9]{0,7}$/;
const REPO_RE = /^(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
const PR_NUM_RE = /^[1-9][0-9]{0,7}$/;
const ORG_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const RESPONSE_URL_RE = /^https:\/\/hooks\.slack\.com\/actions\/[\w-]+\/[\w-]+\/[\w-]+$/u;

const SENTRY_SELECT_OPTIONS = [
  ["r", "✅ 已解决"],
  ["rnr", "🚀 下个版本已解决"],
  ["ae", "📈 激增时再现"],
  ["a10", "🔕 10 次后再现"],
  ["af", "📦 永久归档"],
] as const;

export interface PanelPrTuple {
  repo: string;
  num: string;
  isDraft: boolean;
  summary: string;
}

export interface DigestPanelItem {
  sentryId: string;
  shortId: string;
  owner: string;
  ident?: string;
  multicaIssueId?: string;
  prSource?: string;
  prs: PanelPrTuple[];
}

export interface DigestPanelPayload {
  groupTitle: string;
  items: DigestPanelItem[];
}

export interface DigestPanelRuntime {
  signingSecrets: string[];
  botToken: string;
  sentryOrg: string;
  multicaWebBase: string;
  teamId?: string;
  allowedSenderIds: Set<string>;
  blockedSenderIds: Set<string>;
  allowedChannelIds?: Set<string>;
  store?: ThreadStore;
  fetchImpl: typeof fetch;
}

interface SlackPanelActionPayload {
  type?: string;
  team?: { id?: string };
  user?: { id?: string };
  channel?: { id?: string };
  response_url?: string;
  container?: { is_ephemeral?: boolean; thread_ts?: string; message_ts?: string };
  message?: { ts?: string; thread_ts?: string; blocks?: unknown[] };
  actions?: Array<{ action_id?: string; block_id?: string; value?: string }>;
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const v of values) {
    const trimmed = (v ?? "").trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function parseExplicitUserIds(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "").split(",").map((s) => s.trim()).filter((p) => SLACK_USER_ID_RE.test(p)),
  );
}

function resolveAllowedSenderIds(env: Record<string, string | undefined>): Set<string> {
  for (const candidate of [
    env.SENTRY_ACTION_ALLOWED_SENDER_IDS,
    env.SLACK_PROGRESS_ALLOWED_SENDER_IDS,
    env.RELAY_OWNER_SLACK_USER_ID,
  ]) {
    const parsed = parseExplicitUserIds(candidate);
    if (parsed.size > 0) return parsed;
  }
  return new Set();
}

function escapeSlackMrkdwn(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function loadDigestPanelRuntime(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  storeOverride?: ThreadStore,
): DigestPanelRuntime {
  const signingSecrets = [
    ...new Set(
      [env.SLACK_INTERN_SIGNING_SECRET, env.SLACK_RICA_INTERN_SIGNING_SECRET, env.SLACK_PROGRESS_SIGNING_SECRET]
        .map((s) => (s ?? "").trim())
        .filter(Boolean),
    ),
  ];
  const botToken = firstNonEmpty(env.SLACK_INTERN_BOT_TOKEN, env.SLACK_RICA_INTERN_BOT_TOKEN, env.SLACK_PROGRESS_BOT_TOKEN);
  const rawOrg = firstNonEmpty(env.SENTRY_ORG, DEFAULT_SENTRY_ORG);
  const rawChannels = firstNonEmpty(env.SENTRY_ACTION_ALLOWED_CHANNEL_IDS);
  const allowedChannelIds = rawChannels
    ? new Set(rawChannels.split(",").map((c) => c.trim()).filter((c) => /^[CG][A-Z0-9]+$/u.test(c)))
    : undefined;
  const kvUrl = (env.KV_REST_API_URL ?? "").trim();
  const kvToken = (env.KV_REST_API_TOKEN ?? "").trim();
  return {
    signingSecrets,
    botToken,
    sentryOrg: ORG_SLUG_RE.test(rawOrg) ? rawOrg : DEFAULT_SENTRY_ORG,
    multicaWebBase: DEFAULT_MULTICA_WEB_BASE,
    teamId: (env.SLACK_TEAM_ID ?? "").trim() || undefined,
    allowedSenderIds: resolveAllowedSenderIds(env),
    blockedSenderIds: parseExplicitUserIds(env.SLACK_BLOCKED_SENDER_IDS),
    allowedChannelIds,
    store: storeOverride ?? (kvUrl && kvToken ? new UpstashThreadStore(kvUrl, kvToken, fetchImpl) : undefined),
    fetchImpl,
  };
}

export function parseDigestPanelValue(rawValue: string | undefined): DigestPanelPayload | null {
  let raw: unknown;
  try {
    raw = JSON.parse(rawValue ?? "{}");
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const groupTitle = typeof obj.g === "string" ? obj.g.trim().slice(0, 80) : "";
  if (!groupTitle || !Array.isArray(obj.items) || obj.items.length === 0 || obj.items.length > MAX_PANEL_ITEMS) {
    return null;
  }
  const items: DigestPanelItem[] = [];
  const seenSids = new Set<string>();
  const seenPrKeys = new Set<string>();
  for (const entry of obj.items) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const e = entry as Record<string, unknown>;
    const sentryId = typeof e.s === "string" ? e.s.trim() : "";
    const shortId = typeof e.k === "string" ? e.k.trim().slice(0, 80) : "";
    const owner = typeof e.o === "string" && e.o.trim() ? e.o.trim().slice(0, 48) : "FinTech";
    if (!SENTRY_ID_RE.test(sentryId) || !shortId || seenSids.has(sentryId)) return null;
    seenSids.add(sentryId);
    const ident = typeof e.f === "string" && FIN_IDENT_RE.test(e.f.trim()) ? e.f.trim() : undefined;
    const multicaIssueId = typeof e.m === "string" && MULTICA_ID_RE.test(e.m.trim()) ? e.m.trim() : undefined;
    const prSource = e.src === "resolver" ? "resolver" : undefined;

    const prs: PanelPrTuple[] = [];
    if (e.prs !== undefined) {
      if (!Array.isArray(e.prs) || e.prs.length > MAX_PRS_PER_ITEM) return null;
      for (const row of e.prs) {
        if (!Array.isArray(row) || row.length < 2) return null;
        const repo = typeof row[0] === "string" ? row[0].trim() : "";
        const num = typeof row[1] === "string" ? row[1].trim() : "";
        if (!REPO_RE.test(repo) || !PR_NUM_RE.test(num)) return null;
        const prKey = `${repo}:${num}`;
        if (seenPrKeys.has(prKey)) continue;
        seenPrKeys.add(prKey);
        prs.push({
          repo,
          num,
          isDraft: Boolean(row[2]),
          summary: typeof row[3] === "string" ? row[3].trim().slice(0, 200) : "",
        });
      }
    }
    items.push({ sentryId, shortId, owner, ident, multicaIssueId, prSource, prs });
  }
  return { groupTitle, items };
}

function encodeSentryOptionValue(op: string, item: DigestPanelItem): string {
  const mid = item.multicaIssueId ?? "";
  const fid = item.ident ?? "";
  const full = `${op}|${item.sentryId}|${mid}|${fid}`;
  if (full.length <= 75) return full;
  const noFid = `${op}|${item.sentryId}|${mid}|`;
  return noFid.length <= 75 ? noFid : `${op}|${item.sentryId}||`;
}

function encodePrButtonValue(payload: Record<string, unknown>, isBatch: boolean): string {
  let val = JSON.stringify(payload);
  if (val.length <= 1900) return val;
  for (const cap of [120, 60, 20, 0]) {
    if (isBatch && Array.isArray(payload.prs)) {
      payload.prs = (payload.prs as Array<Record<string, unknown>>).map((p) => ({
        ...p,
        summary: String(p.summary ?? "").slice(0, cap),
      }));
    } else if (typeof payload.summary === "string") {
      payload.summary = payload.summary.slice(0, cap);
    }
    val = JSON.stringify(payload);
    if (val.length <= 1900) return val;
  }
  return val;
}

function buildPanelPrButton(item: DigestPanelItem, sentryOrg: string, multicaWebBase: string): Record<string, unknown> | null {
  if (item.prs.length === 0) return null;
  const multicaUrl = item.multicaIssueId ? `${multicaWebBase}/issues/${item.multicaIssueId}` : "";
  const sentryUrl = `https://${sentryOrg}.sentry.io/issues/${item.sentryId}/`;

  if (item.prs.length === 1) {
    const pr = item.prs[0]!;
    const prUrl = `https://github.com/MoeGolibrary/${pr.repo}/pull/${pr.num}`;
    const val = encodePrButtonValue(
      {
        pr_url: prUrl,
        pr_num: pr.num,
        is_draft: pr.isDraft,
        pr_source: item.prSource ?? "",
        short_id: item.shortId,
        ident: item.ident ?? "",
        multica_url: multicaUrl,
        sentry_url: sentryUrl,
        summary: pr.summary,
      },
      false,
    );
    const confirmMsg = pr.isDraft
      ? `确认将 PR #${pr.num}（当前为 Draft）转发到 fintech-eng 群并提醒前端团队 Review？`
      : `确认将 PR #${pr.num} 转发到 fintech-eng 群并提醒前端团队 Review？`;
    return {
      type: "button",
      action_id: `${REVIEW_FORWARD_ACTION_PREFIX}:${pr.repo}:${pr.num}`,
      text: { type: "plain_text", text: `📤 转发 PR #${pr.num}`, emoji: true },
      value: val,
      confirm: {
        title: { type: "plain_text", text: "转发前端 Review" },
        text: { type: "plain_text", text: confirmMsg },
        confirm: { type: "plain_text", text: "确认转发" },
        deny: { type: "plain_text", text: "取消" },
      },
    };
  }

  const prEntries = item.prs.map((pr) => ({
    pr_url: `https://github.com/MoeGolibrary/${pr.repo}/pull/${pr.num}`,
    pr_num: pr.num,
    is_draft: pr.isDraft,
    summary: pr.summary,
  }));
  const val = encodePrButtonValue(
    {
      prs: prEntries,
      pr_source: item.prSource ?? "",
      short_id: item.shortId,
      ident: item.ident ?? "",
      multica_url: multicaUrl,
      sentry_url: sentryUrl,
    },
    true,
  );
  const numsLabel = item.prs.map((p) => `#${p.num}`).join(" / ");
  const btnText = `📤 转发 ${item.prs.length} 个 PR（${numsLabel}）`;
  const draftNote = item.prs.some((p) => p.isDraft) ? "，含 Draft" : "";
  const digest = createHash("sha256").update(prEntries.map((p) => p.pr_url).join("|")).digest("hex").slice(0, 12);
  return {
    type: "button",
    action_id: `${REVIEW_FORWARD_ACTION_PREFIX}:batch:${digest}`,
    text: { type: "plain_text", text: btnText.length <= 75 ? btnText : `📤 转发 ${item.prs.length} 个 PR`, emoji: true },
    value: val,
    confirm: {
      title: { type: "plain_text", text: "转发前端 Review" },
      text: { type: "plain_text", text: `确认将 ${item.prs.length} 个 PR（${numsLabel}${draftNote}）合并转发到 fintech-eng 群并提醒前端团队 Review？`.slice(0, 280) },
      confirm: { type: "plain_text", text: "确认转发" },
      deny: { type: "plain_text", text: "取消" },
    },
  };
}

export function buildEphemeralPanelBlocks(
  panel: DigestPanelPayload,
  opts: { sentryOrg: string; multicaWebBase: string; panelId: string; receiptThreadTs?: string },
): unknown[] {
  const blocks: unknown[] = [
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `👁️ *${escapeSlackMrkdwn(panel.groupTitle)}*（仅对你可见 · 操作后自动更新并在原 thread 留回执）`,
        },
      ],
    },
  ];
  for (let i = 0; i < panel.items.length; i += 1) {
    const item = panel.items[i]!;
    const links: string[] = [];
    if (item.ident && item.multicaIssueId) {
      links.push(`<${opts.multicaWebBase}/issues/${item.multicaIssueId}|${item.ident}>`);
    }
    links.push(`<https://${opts.sentryOrg}.sentry.io/issues/${item.sentryId}/|Sentry>`);
    for (const pr of item.prs.slice(0, 3)) {
      const label = pr.isDraft ? `Draft PR #${pr.num}` : `PR #${pr.num}`;
      links.push(`<https://github.com/MoeGolibrary/${pr.repo}/pull/${pr.num}|${label}>`);
    }
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `• *${escapeSlackMrkdwn(item.shortId)}* · 负责人：*${escapeSlackMrkdwn(item.owner)}*（${links.join(" ｜ ")}）`,
      },
    });

    const elements: unknown[] = [];
    const prBtn = buildPanelPrButton(item, opts.sentryOrg, opts.multicaWebBase);
    if (prBtn) elements.push(prBtn);
    const label = item.ident ? `${item.shortId}（${item.ident}）` : item.shortId;
    elements.push({
      type: "static_select",
      action_id: `${SENTRY_ACTION_PREFIX}:${item.sentryId}`,
      placeholder: { type: "plain_text", text: "Sentry 处置", emoji: true },
      options: SENTRY_SELECT_OPTIONS.map(([op, text]) => ({
        text: { type: "plain_text", text, emoji: true },
        value: encodeSentryOptionValue(op, item),
      })),
      confirm: {
        title: { type: "plain_text", text: "确认更新 Sentry 状态" },
        text: {
          type: "plain_text",
          text: `确认对 ${label} 执行所选 Sentry 状态变更（已解决 / 下个版本已解决 / 激增再现 / 10 次后再现 / 永久归档）？`.slice(0, 280),
        },
        confirm: { type: "plain_text", text: "确认执行" },
        deny: { type: "plain_text", text: "取消" },
      },
    });
    blocks.push({
      type: "actions",
      block_id: makePanelActionBlockId(opts.panelId, opts.receiptThreadTs, i),
      elements,
    });
  }

  blocks.push({
    type: "actions",
    elements: [
      {
        type: "button",
        action_id: DIGEST_PANEL_CLOSE_ACTION_ID,
        text: { type: "plain_text", text: "收起操作区 ✕", emoji: true },
        value: "close",
      },
    ],
  });
  return blocks;
}

async function sendEphemeralNotice(fetchImpl: typeof fetch, responseUrl: string | undefined, text: string): Promise<Response> {
  if (typeof responseUrl === "string" && RESPONSE_URL_RE.test(responseUrl.trim())) {
    await fetchImpl(responseUrl.trim(), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
      signal: AbortSignal.timeout(2_000),
    }).catch(() => {});
  }
  return new Response("", { status: 200 });
}

export async function routeDigestPanelInteractivity(
  request: Request,
  fallback: (req: Request) => Promise<Response>,
  runtimeOverride?: DigestPanelRuntime,
): Promise<Response> {
  if (request.method !== "POST") return fallback(request);
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const rawBody = await request.clone().text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  let payload: SlackPanelActionPayload;
  try {
    payload = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "null") as SlackPanelActionPayload;
  } catch {
    return fallback(request);
  }
  const action = payload?.type === "block_actions" ? payload.actions?.[0] : undefined;
  const actionId = action?.action_id ?? "";
  const isClose = actionId === DIGEST_PANEL_CLOSE_ACTION_ID;
  const isOpen = actionId.startsWith(`${DIGEST_PANEL_ACTION_PREFIX}:`);
  if (!isOpen && !isClose) return fallback(request);

  const runtime = runtimeOverride ?? loadDigestPanelRuntime();
  if (runtime.signingSecrets.length === 0 || !runtime.botToken || !runtime.teamId) {
    return Response.json({ error: "interactivity_not_configured" }, { status: 503 });
  }
  const ts = request.headers.get("x-slack-request-timestamp") ?? undefined;
  const sig = request.headers.get("x-slack-signature") ?? undefined;
  if (!runtime.signingSecrets.some((s) => verifySlackSignature(rawBody, ts, sig, s))) {
    return Response.json({ error: "invalid_signature" }, { status: 401 });
  }
  if (payload.team?.id !== runtime.teamId) {
    return Response.json({ error: "team_mismatch" }, { status: 403 });
  }

  const clickerId = payload.user?.id ?? "";
  if (!clickerId || !runtime.allowedSenderIds.has(clickerId) || runtime.blockedSenderIds.has(clickerId)) {
    return sendEphemeralNotice(runtime.fetchImpl, payload.response_url, "无权展开 FinTech 快捷操作区，请联系值守管理员。");
  }
  if (runtime.allowedChannelIds && (!payload.channel?.id || !runtime.allowedChannelIds.has(payload.channel.id))) {
    return sendEphemeralNotice(runtime.fetchImpl, payload.response_url, "当前频道未开启 FinTech 快捷操作区权限。");
  }

  if (isClose) {
    if (payload.container?.is_ephemeral === true && typeof payload.response_url === "string" && RESPONSE_URL_RE.test(payload.response_url.trim())) {
      await runtime.fetchImpl(payload.response_url.trim(), {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ delete_original: true }),
        signal: AbortSignal.timeout(2_000),
      }).catch(() => {});
    }
    return new Response("", { status: 200 });
  }

  const panel = parseDigestPanelValue(action?.value);
  const channelId = payload.channel?.id;
  if (!panel || !channelId) {
    return sendEphemeralNotice(runtime.fetchImpl, payload.response_url, "操作区数据解析失败，请联系值守管理员。");
  }
  // Separate receipt thread target (message.thread_ts || message.ts) from ephemeral target (only existing threads).
  const receiptThreadTs = payload.message?.thread_ts || payload.message?.ts;
  const ephemeralThreadTs = payload.message?.thread_ts;
  const panelId = randomUUID().replaceAll("-", "").slice(0, 12);
  const blocks = buildEphemeralPanelBlocks(panel, {
    sentryOrg: runtime.sentryOrg,
    multicaWebBase: runtime.multicaWebBase,
    panelId,
    receiptThreadTs,
  });

  try {
    await saveEphemeralPanelBlocks(runtime.store, panelId, blocks).catch((err) =>
      console.warn("[digest-panel] panel_store_failed", err),
    );
    const resp = await runtime.fetchImpl("https://slack.com/api/chat.postEphemeral", {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${runtime.botToken}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        channel: channelId,
        user: clickerId,
        ...(ephemeralThreadTs ? { thread_ts: ephemeralThreadTs } : {}),
        text: `${panel.groupTitle}（仅对你可见）`,
        blocks,
      }),
      signal: AbortSignal.timeout(2_500),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok || !data.ok) {
      throw new Error(`slack_postEphemeral_error:${String(data.error ?? resp.status)}`);
    }
  } catch (err) {
    console.warn("[digest-panel] post_ephemeral_failed", err);
    return sendEphemeralNotice(runtime.fetchImpl, payload.response_url, "展开个人操作区失败，请稍后重试。");
  }
  return new Response("", { status: 200 });
}
