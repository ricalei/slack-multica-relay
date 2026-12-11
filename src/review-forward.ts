import { randomUUID } from "node:crypto";
import { verifySlackSignature } from "./signature.js";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";

export const REVIEW_FORWARD_ACTION_PREFIX = "fintech_forward_pr_review";
export const REVIEW_FORWARD_DONE_PREFIX = "fintech_forward_pr_done";

const DEFAULT_CHANNEL_ID = "C09QB3843DG";
const DEFAULT_SUBTEAM_ID = "S072KGYD1AB";
const DEFAULT_SUBTEAM_HANDLE = "fintech-front-end";
const DEFAULT_WORKSPACE_URL = "https://moegoworkspace.slack.com";
const DEDUP_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_BODY_BYTES = 256 * 1024;
const VALID_PR_URL_RE =
  /^https:\/\/github\.com\/MoeGolibrary\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/;
const ALLOWED_MULTICA_HOST = "multica.devops.moego.dev";

export interface ReviewForwardButtonValue {
  pr_url: string;
  pr_num?: string;
  is_draft?: boolean;
  pr_source?: string;
  short_id?: string;
  ident?: string;
  multica_url?: string;
  sentry_url?: string;
  summary?: string;
}

export interface ReviewForwardRuntime {
  signingSecrets: string[];
  botToken: string;
  teamId?: string;
  allowedSenderIds?: Set<string>;
  targetChannelId: string;
  subteamId: string;
  subteamHandle: string;
  workspaceUrl: string;
  store?: ThreadStore;
  fetchImpl: typeof fetch;
}

interface SlackBlockActionPayload {
  type?: string;
  team?: { id?: string };
  user?: { id?: string; username?: string; name?: string };
  channel?: { id?: string };
  response_url?: string;
  message?: {
    ts?: string;
    thread_ts?: string;
    text?: string;
    blocks?: unknown[];
  };
  actions?: Array<{
    action_id?: string;
    value?: string;
  }>;
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const v of values) {
    const trimmed = (v ?? "").trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}

function parseAllowedSenders(env: Record<string, string | undefined>): Set<string> | undefined {
  const raw = firstNonEmpty(
    env.REVIEW_FORWARD_ALLOWED_SENDER_IDS,
    env.SLACK_BUG_ALLOWED_SENDER_IDS,
    env.SLACK_PROGRESS_ALLOWED_SENDER_IDS,
    env.RELAY_OWNER_SLACK_USER_ID,
  );
  if (!raw) return new Set<string>();
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === "all")) return undefined;
  return new Set(parts);
}

function sanitizeHttpsUrl(
  raw: string | undefined,
  allowHost: (host: string) => boolean,
): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" || !allowHost(u.hostname.toLowerCase())) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

function escapeSlackMrkdwn(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function loadReviewForwardRuntime(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  storeOverride?: ThreadStore,
): ReviewForwardRuntime {
  const signingSecrets = [
    ...new Set(
      [
        env.SLACK_INTERN_SIGNING_SECRET,
        env.SLACK_RICA_INTERN_SIGNING_SECRET,
        env.SLACK_PROGRESS_SIGNING_SECRET,
      ]
        .map((s) => (s ?? "").trim())
        .filter((s) => s.length > 0),
    ),
  ];

  const botToken = firstNonEmpty(
    env.SLACK_INTERN_BOT_TOKEN,
    env.SLACK_RICA_INTERN_BOT_TOKEN,
    env.SLACK_PROGRESS_BOT_TOKEN,
  );
  const kvUrl = (env.KV_REST_API_URL ?? "").trim();
  const kvToken = (env.KV_REST_API_TOKEN ?? "").trim();
  const store =
    storeOverride ??
    (kvUrl && kvToken ? new UpstashThreadStore(kvUrl, kvToken, fetchImpl) : undefined);

  return {
    signingSecrets,
    botToken,
    teamId: (env.SLACK_TEAM_ID ?? "").trim() || undefined,
    allowedSenderIds: parseAllowedSenders(env),
    targetChannelId: firstNonEmpty(env.REVIEW_FORWARD_CHANNEL_ID, DEFAULT_CHANNEL_ID),
    subteamId: firstNonEmpty(env.REVIEW_FORWARD_SUBTEAM_ID, DEFAULT_SUBTEAM_ID),
    subteamHandle: firstNonEmpty(env.REVIEW_FORWARD_SUBTEAM_HANDLE, DEFAULT_SUBTEAM_HANDLE),
    workspaceUrl: firstNonEmpty(env.SLACK_WORKSPACE_URL, DEFAULT_WORKSPACE_URL).replace(/\/+$/, ""),
    store,
    fetchImpl,
  };
}

export function buildReviewForwardMessage(
  item: ReviewForwardButtonValue,
  opts: {
    subteamId: string;
    subteamHandle: string;
    clickerUserId?: string;
  },
): { text: string; blocks: unknown[] } {
  const draftTag = item.is_draft ? " [Draft]" : "";
  const aiTag = item.pr_source === "resolver" ? " · 🤖 Bug Resolver" : "";
  const summary =
    (item.summary ?? "").trim() || "自动闭环生成的修复 PR，请协助 Review。";
  const shortId = (item.short_id ?? "").trim();
  const ident = (item.ident ?? "").trim();

  const line1Elems: unknown[] = [
    { type: "link", url: item.pr_url },
    { type: "text", text: `${draftTag}${aiTag} ` },
    { type: "usergroup", usergroup_id: opts.subteamId },
    { type: "text", text: " 请帮忙 Review，PTAL～" },
  ];
  if (opts.clickerUserId) {
    line1Elems.push(
      { type: "text", text: "（由 " },
      { type: "user", user_id: opts.clickerUserId },
      { type: "text", text: " 发起）" },
    );
  }

  const bullet1 = {
    type: "rich_text_section",
    elements: [
      { type: "text", text: "改动说明：", style: { bold: true } },
      { type: "text", text: summary },
    ],
  };

  const b2Elems: unknown[] = [
    { type: "text", text: "关联问题：", style: { bold: true } },
    { type: "text", text: `${shortId || "FinTech PR"}（` },
  ];
  let linksAdded = false;
  if (ident && item.multica_url) {
    b2Elems.push({ type: "link", url: item.multica_url, text: ident });
    linksAdded = true;
  }
  if (item.sentry_url) {
    if (linksAdded) b2Elems.push({ type: "text", text: " ｜ " });
    b2Elems.push({ type: "link", url: item.sentry_url, text: "Sentry" });
    linksAdded = true;
  }
  if (!linksAdded) {
    b2Elems.push({ type: "text", text: "见 PR 描述" });
  }
  b2Elems.push({ type: "text", text: "）" });

  const blocks = [
    {
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: line1Elems },
        {
          type: "rich_text_list",
          style: "bullet",
          elements: [bullet1, { type: "rich_text_section", elements: b2Elems }],
        },
      ],
    },
  ];

  const text = [
    `${item.pr_url}${draftTag}${aiTag} <!subteam^${opts.subteamId}> 请帮忙 Review，PTAL～`,
    `- 改动说明：${escapeSlackMrkdwn(summary)}`,
    `- 关联问题：${escapeSlackMrkdwn(shortId || "PR")}（${escapeSlackMrkdwn(ident || opts.subteamHandle)}）`,
  ].join("\n");

  return { text, blocks };
}

export function markActionButtonForwarded(
  blocks: unknown[] | undefined,
  actionId: string,
  prNum: string,
  prRepo?: string,
): unknown[] | undefined {
  if (!Array.isArray(blocks) || blocks.length === 0) return undefined;
  let changed = false;
  const doneSuffix = prRepo ? `${prRepo}:${prNum}` : prNum;
  const makeDoneBtn = (rawValue: unknown) => ({
    type: "button",
    action_id: `${REVIEW_FORWARD_DONE_PREFIX}:${doneSuffix}`,
    text: {
      type: "plain_text",
      text: `✅ 已转发 PR #${prNum}`,
      emoji: true,
    },
    value: typeof rawValue === "string" ? rawValue : prNum,
  });

  const updated = blocks.map((block) => {
    if (!block || typeof block !== "object") return block;
    const b = block as Record<string, unknown>;
    if (b.type === "section" && b.accessory && typeof b.accessory === "object") {
      const acc = b.accessory as Record<string, unknown>;
      if (acc.action_id === actionId) {
        changed = true;
        return { ...b, accessory: makeDoneBtn(acc.value) };
      }
      return block;
    }
    if (b.type === "actions" && Array.isArray(b.elements)) {
      const nextElems = (b.elements as unknown[]).map((elem) => {
        if (!elem || typeof elem !== "object") return elem;
        const btn = elem as Record<string, unknown>;
        if (btn.action_id !== actionId) return elem;
        changed = true;
        return makeDoneBtn(btn.value);
      });
      return { ...b, elements: nextElems };
    }
    return block;
  });
  return changed ? updated : undefined;
}

async function slackApi(
  runtime: ReviewForwardRuntime,
  method: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const resp = await runtime.fetchImpl(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${runtime.botToken}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  if (!resp.ok) {
    throw new Error(`slack_${method}_http_${resp.status}`);
  }
  const data = (await resp.json()) as Record<string, unknown>;
  if (!data.ok) {
    throw new Error(`slack_${method}_error:${String(data.error ?? "unknown")}`);
  }
  return data;
}

async function sendEphemeral(
  runtime: ReviewForwardRuntime,
  responseUrl: string | undefined,
  text: string,
): Promise<void> {
  const safeUrl = sanitizeHttpsUrl(responseUrl, (h) => h === "hooks.slack.com");
  if (!safeUrl) return;
  await runtime.fetchImpl(safeUrl, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      response_type: "ephemeral",
      replace_original: false,
      text,
    }),
    signal: AbortSignal.timeout(4_000),
  }).catch((err) => console.warn("[review-forward] ephemeral_failed", err));
}

export async function acceptSlackInteractivity(
  request: Request,
  runtime: ReviewForwardRuntime = loadReviewForwardRuntime(),
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, { status: 405 });
  }
  if (runtime.signingSecrets.length === 0 || !runtime.botToken || !runtime.store) {
    return Response.json({ error: "interactivity_not_configured" }, { status: 503 });
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const timestamp = request.headers.get("x-slack-request-timestamp") ?? undefined;
  const signature = request.headers.get("x-slack-signature") ?? undefined;
  const verified = runtime.signingSecrets.some((secret) =>
    verifySlackSignature(rawBody, timestamp, signature, secret),
  );
  if (!verified) {
    return Response.json({ error: "invalid_signature" }, { status: 401 });
  }

  const rawPayload = new URLSearchParams(rawBody).get("payload");
  if (!rawPayload) {
    return Response.json({ error: "missing_payload" }, { status: 400 });
  }

  let payload: SlackBlockActionPayload;
  try {
    payload = JSON.parse(rawPayload) as SlackBlockActionPayload;
  } catch {
    return Response.json({ error: "invalid_payload_json" }, { status: 400 });
  }

  if (runtime.teamId && payload.team?.id !== runtime.teamId) {
    return Response.json({ error: "team_mismatch" }, { status: 403 });
  }

  if (payload.type !== "block_actions" || !Array.isArray(payload.actions) || payload.actions.length === 0) {
    return new Response("", { status: 200 });
  }

  const action = payload.actions[0]!;
  const actionId = action.action_id ?? "";
  if (actionId.startsWith(REVIEW_FORWARD_DONE_PREFIX)) {
    await sendEphemeral(runtime, payload.response_url, "该 PR 已转发至 #fintech-eng，无需重复发送。");
    return new Response("", { status: 200 });
  }
  if (!actionId.startsWith(REVIEW_FORWARD_ACTION_PREFIX)) {
    return new Response("", { status: 200 });
  }

  const clickerId = payload.user?.id;
  if (runtime.allowedSenderIds && (!clickerId || !runtime.allowedSenderIds.has(clickerId))) {
    await sendEphemeral(runtime, payload.response_url, "无权执行转发操作，请联系 FinTech 值守管理员。");
    return new Response("", { status: 200 });
  }

  let rawItem: ReviewForwardButtonValue;
  try {
    rawItem = JSON.parse(action.value ?? "{}") as ReviewForwardButtonValue;
  } catch {
    await sendEphemeral(runtime, payload.response_url, "按钮数据解析失败，请联系值守管理员。");
    return new Response("", { status: 200 });
  }

  const prUrl = (rawItem.pr_url ?? "").trim();
  const prMatch = VALID_PR_URL_RE.exec(prUrl);
  if (!prMatch) {
    await sendEphemeral(runtime, payload.response_url, "仅支持转发 MoeGolibrary 仓库的 PR 链接。");
    return new Response("", { status: 200 });
  }
  const prRepo = prMatch[1]!;
  const prNum = prMatch[2]!;
  const item: ReviewForwardButtonValue = {
    pr_url: prUrl,
    pr_num: prNum,
    is_draft: Boolean(rawItem.is_draft),
    pr_source: typeof rawItem.pr_source === "string" ? rawItem.pr_source.slice(0, 32) : undefined,
    short_id: typeof rawItem.short_id === "string" ? rawItem.short_id.slice(0, 120) : undefined,
    ident: typeof rawItem.ident === "string" ? rawItem.ident.slice(0, 40) : undefined,
    multica_url: sanitizeHttpsUrl(rawItem.multica_url, (h) => h === ALLOWED_MULTICA_HOST),
    sentry_url: sanitizeHttpsUrl(rawItem.sentry_url, (h) => h === "sentry.io" || h.endsWith(".sentry.io")),
    summary: typeof rawItem.summary === "string" ? rawItem.summary.slice(0, 500) : undefined,
  };

  const dedupKey = `review_forward:${prUrl}`;
  const lockOwner = `${clickerId ?? "user"}:${randomUUID()}`;
  let acquired = false;
  try {
    acquired = await runtime.store.setIfAbsent(dedupKey, lockOwner, DEDUP_TTL_SECONDS);
  } catch (err) {
    console.warn("[review-forward] dedup_store_failed", err);
    await sendEphemeral(runtime, payload.response_url, "去重存储暂时不可用，请稍后重试。");
    return new Response("", { status: 200 });
  }
  if (!acquired) {
    await sendEphemeral(runtime, payload.response_url, `PR #${prNum} 已转发至 #fintech-eng，无需重复发送。`);
    return new Response("", { status: 200 });
  }

  const built = buildReviewForwardMessage(item, {
    subteamId: runtime.subteamId,
    subteamHandle: runtime.subteamHandle,
    clickerUserId: clickerId,
  });

  let postedTs = "";
  try {
    const sent = await slackApi(runtime, "chat.postMessage", {
      channel: runtime.targetChannelId,
      text: built.text,
      blocks: built.blocks,
      unfurl_links: false,
      unfurl_media: false,
    });
    postedTs = String(sent.ts ?? "");
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("slack_chat.postMessage_error:")) {
      await runtime.store.releaseIfOwner(dedupKey, lockOwner).catch(() => {});
    }
    await sendEphemeral(
      runtime,
      payload.response_url,
      `转发失败（${err instanceof Error ? err.message : "unknown"}），请稍后重试。`,
    );
    return new Response("", { status: 200 });
  }

  const permalink = postedTs
    ? `${runtime.workspaceUrl}/archives/${runtime.targetChannelId}/p${postedTs.replace(".", "")}`
    : "";
  const sourceChannelId = payload.channel?.id;
  const sourceMessageTs = payload.message?.ts;
  const sourceThreadTs = payload.message?.thread_ts || sourceMessageTs;
  const updatedBlocks = markActionButtonForwarded(payload.message?.blocks, actionId, prNum, prRepo);

  const followups: Array<Promise<unknown>> = [];
  if (sourceChannelId && sourceThreadTs) {
    const who = clickerId ? `<@${clickerId}> ` : "";
    const linkPart = permalink ? `（<${permalink}|直达消息>）` : "";
    followups.push(
      slackApi(runtime, "chat.postMessage", {
        channel: sourceChannelId,
        thread_ts: sourceThreadTs,
        text: `✅ ${who}已将 <${prUrl}|PR #${prNum}> 转发至 <#${runtime.targetChannelId}> 请 \`@${runtime.subteamHandle}\` Review${linkPart}`,
        unfurl_links: false,
        unfurl_media: false,
      }).catch((err) => console.warn("[review-forward] receipt_failed", err)),
    );
  }
  if (sourceChannelId && sourceMessageTs && updatedBlocks) {
    followups.push(
      slackApi(runtime, "chat.update", {
        channel: sourceChannelId,
        ts: sourceMessageTs,
        text: payload.message?.text ?? `PR #${prNum} 已转发`,
        blocks: updatedBlocks,
      }).catch((err) => console.warn("[review-forward] chat_update_failed", err)),
    );
  }
  await Promise.allSettled(followups);
  return new Response("", { status: 200 });
}
