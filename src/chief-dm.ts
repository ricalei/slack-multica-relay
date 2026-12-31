import type { RelayConfig } from "./config.js";
import { type ChiefLedger, type ChiefResult, type LedgerItem, cardSummary, finished, safePrUrls, tsPattern, unsafeOwnerText } from "./chief-ledger.js";
import { assertSafe, hasSecret } from "./secret-scan.js";
import { compareTimestamp } from "./cancellation.js";
import { digest } from "./thread-router.js";

interface SlackResponse {
  team_id?: string;
  user_id?: string;
  bot_id?: string;
  channel?: string | { id?: string; user?: string; is_channel?: boolean; is_group?: boolean;
    is_im?: boolean; is_mpim?: boolean; is_shared?: boolean; is_ext_shared?: boolean; is_pending_ext_shared?: boolean;
    is_archived?: boolean; context_team_id?: string };
  ts?: string;
  ok?: boolean;
  error?: string;
  messages?: { ts: string; user: string; blocks?: { block_id?: string }[] }[];
}

const replyErrors = new Map([
  ["not_in_channel", "Rbot 不在目标频道"], ["channel_not_found", "找不到目标频道"],
  ["is_archived", "目标频道已归档"], ["missing_scope", "Rbot 缺少发送权限"],
  ["restricted_action", "频道限制发帖"], ["msg_too_long", "消息过长"],
  ["http_rejected", "Slack 拒绝了发送请求"],
]);

class ReplyRejected extends Error {
  constructor(readonly code: string) { super("reply_rejected"); }
}

async function slack(c: RelayConfig, method: string, body: Record<string, unknown>, fetchImpl: typeof fetch) {
  const read = method.startsWith("conversations.") && method !== "conversations.open";
  const url = new URL("https://slack.com/api/" + method);
  if (read) url.search = new URLSearchParams(body as Record<string, string>).toString();
  const serialized = JSON.stringify(body);
  assertSafe(serialized, c);
  const response = await fetchImpl(url.toString(), {
    method: read ? "GET" : "POST", redirect: "error",
    headers: { authorization: "Bearer " + c.chief!.botToken, "content-type": "application/json; charset=utf-8" },
    body: read ? undefined : serialized, signal: AbortSignal.timeout(method === "assistant.threads.setStatus" ? 900 : 2000),
  });
  const reply = method === "chat.postMessage" && /^[CG]/u.test(String(body.channel));
  const refused = reply && [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(response.status);
  if (!response.ok && !refused) throw new Error("slack_unavailable");
  // A definite HTTP rejection does not depend on Slack returning a JSON error body.
  const result = (refused ? await response.json().catch(() => null) : await response.json()) as SlackResponse | null;
  if (reply && (refused || result?.ok === false) && result?.error && replyErrors.has(result.error))
    throw new ReplyRejected(result.error);
  if (refused) throw new ReplyRejected("http_rejected");
  if (result?.ok === false) throw new Error("slack_rejected");
  if (result?.ok !== true) throw new Error("slack_unavailable");
  return result;
}

export const stageLimit = 120;
export async function setThreadStatus(c: RelayConfig, channel: string, threadTs: string, status: string,
  loadingMessages?: string[], fetchImpl: typeof fetch = fetch) {
  try {
    const clip = (text: string) => {
      assertSafe(text, c);
      return text.slice(0, stageLimit).replace(/[\uD800-\uDBFF]$/u, "");
    };
    await slack(c, "assistant.threads.setStatus", {
      channel_id: channel, thread_ts: threadTs, status: clip(status),
      ...(loadingMessages?.length ? { loading_messages: loadingMessages.slice(0, 10).map(clip) } : {}),
    }, fetchImpl);
  } catch {
    console.warn("chief_thread_status_failed");
  }
}

export function showThreadStatus(c: RelayConfig, item: LedgerItem, fetchImpl: typeof fetch, messages?: string[]) {
  if (item.executor !== "chief" || !item.dmChannelId || !item.dmMessageTs) return;
  const running = item.status === "running";
  return setThreadStatus(c, item.dmChannelId, item.dmMessageTs, running ? item.progressStage ?? "正在分析与处理…" : "",
    running && !item.progressStage ? ["正在阅读任务…", "正在核对上下文…", "正在处理请求…"] : messages, fetchImpl);
}

const labels = {
  open: "待处理", running: "处理中", awaiting_approval: "待确认",
  awaiting_owner: "待本人处理", done: "已办完", dismissed: "已忽略",
};
const titles = { pr_review: "PR 审查", release: "发版审批", eyes: "关注", mention: "提及", dm: "私聊" };
const icons = { open: "🆕", running: "⏳", awaiting_approval: "🟡", awaiting_owner: "🟠", done: "✅", dismissed: "⚪" };
const plain = (text: string) => ({ type: "plain_text", text });
const mrkdwn = (text: string) => ({ type: "mrkdwn", text, verbatim: true });

const slackPermalink = /^https:\/\/(?:[a-zA-Z0-9-]+\.)?slack\.com\/archives\/[A-Z0-9]+\/p\d+(?:\?thread_ts=\d+\.\d+&cid=[A-Z0-9]+)?$/u;

export function issueLink(item: LedgerItem, c?: RelayConfig): string {
  const host = "https://multica.devops.moego.dev";
  if (item.executor !== "chief" || !item.multicaIssueId || !/^[\w-]{1,100}$/u.test(item.multicaIssueId) ||
      c?.chief?.multicaApiBaseUrl !== host) return "";
  return `<${host}/rica/issues/${item.multicaIssueId}|📋 查看实时日志>`;
}

function cardLinks(item: LedgerItem, c?: RelayConfig) {
  let urls = item.blocked ? [] : safePrUrls(item.prUrls ?? item.text ?? "", item.entryType);
  // Old initial previews are raw prefixes and can end inside a link or its label.
  if (!item.blocked && !item.prUrls && !urls.length && !item.text?.startsWith(item.summary))
    urls = safePrUrls(item.summary, item.entryType);
  const links = urls.map(url => {
    const number = url.split("/").at(-1);
    const duplicate = urls.some(other => other !== url && other.endsWith("/" + number));
    const repo = duplicate ? url.split("/")[4] + " " : "";
    return `<${url}|🔗 ${repo}PR #${number}>`;
  });
  const report = firstReport(item, c);
  if (report) links.push(`<${report}|📊 验收报告>`);
  const issue = issueLink(item, c);
  if (issue) links.push(issue);
  if (item.permalink.length <= 400 && slackPermalink.test(item.permalink))
    links.push(`<${item.permalink}|💬 查看原消息>`);
  return { type: "context", elements: [mrkdwn(links.join(" · ") || "查看原消息")] };
}

// Only authenticated channel messages opt in at ingress. Older ledger rows have no provenance.
function replyHash(item: LedgerItem, c: RelayConfig): string | undefined {
  const { channelId, threadTs, messageTs, draftReply, threadReply } = item;
  if (!threadReply || threadReply === "sending" || item.blocked || item.manualOnly ||
      item.executor !== "chief" || item.entryType !== "mention" || !item.resultHash ||
      !["awaiting_approval", "awaiting_owner"].includes(item.status) ||
      !/^[CG][A-Z0-9]+$/u.test(channelId) || c.blockedChannelIds.has(channelId) ||
      (!c.allowAllChannels && !c.allowedChannelIds.has(channelId)) || c.blockedSenderIds.has(item.requesterId) ||
      !tsPattern.test(threadTs) || !tsPattern.test(messageTs) || compareTimestamp(threadTs, messageTs) > 0 ||
      item.id !== digest([c.teamId, channelId, messageTs].join(":")) ||
      !draftReply?.trim() || draftReply.length > 2900 || unsafeOwnerText(draftReply, c) ||
      /@|<!|<#|&lt;!|[\u202a-\u202e\u2066-\u2069]/iu.test(draftReply)) return;
  const hash = digest(draftReply);
  if (threadReply === "eligible") return hash;
  if ("failedRevision" in threadReply) return threadReply.failedRevision < item.revision ? hash : undefined;
  if (threadReply.sentRevision < item.revision && threadReply.sentDraftHash !== hash) return hash;
}

// Bind the confirmed preview to both the original thread and its specific Owner card.
function previewKey(item: LedgerItem, hash: string) {
  return digest(JSON.stringify([item.id, item.revision, hash, item.channelId, item.threadTs, item.dmChannelId, item.dmMessageTs]));
}

// Slack Connect membership can change between the preview and the click.
async function internalRoom(c: RelayConfig, channel: string, fetchImpl: typeof fetch) {
  try {
    const { channel: room } = await slack(c, "conversations.info", { channel }, fetchImpl);
    return typeof room === "object" && room.id === channel && (room.is_channel === true || room.is_group === true) &&
      room.is_im === false && room.is_mpim === false && room.is_shared === false && room.is_ext_shared === false &&
      !room.is_pending_ext_shared && !room.is_archived && (!room.context_team_id || room.context_team_id === c.teamId);
  } catch {
    return false;
  }
}

export async function sendThreadReply(c: RelayConfig, ledger: ChiefLedger, item: LedgerItem,
  draftHash: string, fetchImpl: typeof fetch) {
  const ignored = () => Response.json({ action: "ignored" });
  if (!item.draftReply || digest(item.draftReply) !== draftHash || item.blocked) return ignored();
  const pending = item.threadReply === "sending";
  const receipt = item.threadReply;
  const settled = typeof receipt === "object" &&
    ("failedRevision" in receipt ? receipt.failedRevision : receipt.sentRevision) === item.revision;
  if (!pending && !settled && (replyHash(item, c) !== draftHash ||
      item.replyPreview !== previewKey(item, draftHash))) return ignored();
  if (await openOwnerDm(c, fetchImpl) !== item.dmChannelId) return ignored();
  if (pending || settled) {
    // A retry after a failed chat.update repairs the DM only.
    await updateProgressCard(c, item, fetchImpl);
    return ignored();
  }
  if (!await internalRoom(c, item.channelId, fetchImpl)) {
    item.replyPreview = undefined;
    await ledger.save(item);
    await updateProgressCard(c, item, fetchImpl);
    return ignored();
  }
  const body = { channel: item.channelId, thread_ts: item.threadTs, text: item.draftReply,
    mrkdwn: false, parse: "none", link_names: false, unfurl_links: false, unfurl_media: false,
    blocks: [{ type: "section", text: plain(item.draftReply) }] };
  assertSafe(JSON.stringify(body), c);
  // The caller holds the item lock. Persist uncertainty before the only external POST.
  item.replyPreview = undefined;
  item.threadReply = "sending";
  await ledger.save(item);
  const result = await slack(c, "chat.postMessage", body, fetchImpl)
    .catch(error => error instanceof ReplyRejected ? error : undefined);
  if (result instanceof ReplyRejected) {
    item.threadReply = { failedRevision: item.revision, error: result.code };
    await ledger.save(item);
    await updateProgressCard(c, item, fetchImpl);
    return Response.json({ action: "rejected" });
  }
  if (result?.channel !== item.channelId || !result.ts || !tsPattern.test(result.ts)) {
    await updateProgressCard(c, item, fetchImpl);
    return Response.json({ action: "unknown" });
  }
  const permalink = `https://slack.com/archives/${item.channelId}/p${result.ts.replace(".", "")}?thread_ts=${item.threadTs}&cid=${item.channelId}`;
  item.threadReply = { sentRevision: item.revision, sentDraftHash: draftHash, ts: result.ts, permalink };
  await ledger.save(item);
  await updateProgressCard(c, item, fetchImpl);
  return Response.json({ action: "sent" });
}

function replyNotice(item: LedgerItem) {
  const receipt = item.threadReply;
  if (receipt === "sending") return "原帖发送结果未知，请核查原帖，勿重复发送。";
  if (typeof receipt !== "object") return "";
  if ("failedRevision" in receipt) {
    if (receipt.failedRevision !== item.revision) return "";
    return `未发回原帖：${replyErrors.get(receipt.error) ?? "发送被拒绝"}。处理后请补充说明，重新预览确认。`;
  }
  return slackPermalink.test(receipt.permalink) ? `<${receipt.permalink}|已发回原帖>（第 ${receipt.sentRevision} 轮）` : "";
}

export function card(item: LedgerItem, c?: RelayConfig, verifiedRoom = false) {
  const hash = c && verifiedRoom ? replyHash(item, c) : undefined;
  const notice = replyNotice(item);
  const title = titles[item.entryType] + " · " + labels[item.status];
  const heading = `${icons[item.status]} *${title}*  \`${item.tier}\``;
  const summary = item.blocked ? "敏感内容已拦截，请手动处理。" : cardSummary(item.summary, c) ?? "敏感内容已拦截";
  const running = item.executor === "chief" && item.status === "running" && !item.blocked;
  const stage = running && item.progressStage && cardSummary(item.progressStage, c);
  const time = Date.parse(item.progressAt ?? "");
  const progress = stage ? "\n当前阶段 · " + stage + (Number.isFinite(time)
    ? " · " + new Date(time + 8 * 3600000).toISOString().slice(11, 16) : "") : "";
  const actions = [
    ["done", "我已办完"], ["dismiss", "忽略归档"], ["revise", "补充说明"], ["handoff", "交给助理"],
  ].filter(([key]) => !item.blocked || key === "done" || key === "dismiss");
  if (hash) actions.push(["send", "发回原帖"]);
  if (running && item.multicaIssueId && /^[\w-]{1,100}$/u.test(item.multicaIssueId)) actions.push(["status", "🔄 查状态"]);
  return {
    text: title + " · " + item.tier,
    blocks: [
      { type: "section", block_id: "chief_" + item.id, text: mrkdwn(heading + "\n" + summary + progress) },
      cardLinks(item, c),
      ...(notice ? [{ type: "section", text: mrkdwn(notice) }] : []),
      ...(hash ? [{ type: "section", text: plain("发回原帖预览（仅发送以下正文）\n" + item.draftReply) }] : []),
      ...(finished(item) ? [] : [{ type: "actions", elements: actions.map(([key, label]) => ({
        type: "button", action_id: "chief_item_" + key, text: plain(label), value: item.id + ":" + item.revision + (key === "send" ? ":" + hash : ""),
      })) }]),
      { type: "divider" },
    ],
  };
}

export async function openRevision(c: RelayConfig, trigger: string, metadata: string, fetchImpl: typeof fetch) {
  await slack(c, "views.open", {
    trigger_id: trigger,
    view: {
      type: "modal", callback_id: "chief_item_revise", private_metadata: metadata,
      title: plain("补充说明"), submit: plain("交给助理"), close: plain("取消"),
      blocks: [{ type: "input", block_id: "instruction", label: plain("希望助理如何调整？"),
        element: { type: "plain_text_input", action_id: "note", multiline: true, max_length: 2000 } }],
    },
  }, fetchImpl);
}

// A reply may reach the queue after Slack posted the card but before Redis received its ts.
export async function recoverParent(c: RelayConfig, channel: string, stamp: string, fetchImpl: typeof fetch) {
  const history = await slack(c, "conversations.history",
    { channel, latest: stamp, inclusive: "true", limit: "1" }, fetchImpl);
  const root = history.messages?.find(m => m.user === c.chief!.botUserId && m.ts === stamp);
  return /^chief_([a-f0-9]{64})$/u.exec(root?.blocks?.[0]?.block_id ?? "")?.[1];
}

// On an ambiguous write, recover the exact Rbot block before allowing any new POST.
async function postOnce(c: RelayConfig, ledger: ChiefLedger, item: LedgerItem, key: string,
  body: Record<string, unknown>, fetchImpl: typeof fetch): Promise<string> {
  if (item.posting) {
    if (item.posting !== key) throw new Error("ambiguous_slack_post");
    const history = await slack(c, item.dmMessageTs ? "conversations.replies" : "conversations.history",
      { channel: item.dmChannelId, ...(item.dmMessageTs ? { ts: item.dmMessageTs } : {}), limit: "100" }, fetchImpl);
    const found = history.messages?.find(m => m.user === c.chief!.botUserId &&
      m.blocks?.some(b => b.block_id === key) && tsPattern.test(m.ts));
    if (!found) throw new Error("ambiguous_slack_post");
    return found.ts;
  }
  assertSafe(JSON.stringify(body), c);
  item.posting = key;
  await ledger.save(item);
  try {
    const response = await slack(c, "chat.postMessage", body, fetchImpl);
    if (response.channel !== item.dmChannelId || !response.ts || !tsPattern.test(response.ts))
      throw new Error("ambiguous_slack_post");
    return response.ts;
  } catch (e) {
    if (e instanceof Error && e.message === "slack_rejected") {
      item.posting = undefined;
      await ledger.save(item);
    }
    throw e;
  }
}

export async function openOwnerDm(c: RelayConfig, fetchImpl: typeof fetch) {
  const identity = await slack(c, "auth.test", {}, fetchImpl);
  if (identity.team_id !== c.teamId || identity.user_id !== c.chief!.botUserId || !identity.bot_id)
    throw new Error("invalid_bot_identity");
  const opened = await slack(c, "conversations.open", { users: c.ownerSlackUserId, return_im: true }, fetchImpl);
  const dm = typeof opened.channel === "object" ? opened.channel : undefined;
  if (typeof dm?.id !== "string" || !/^D[A-Z0-9]+$/u.test(dm.id) || dm.user !== c.ownerSlackUserId)
    throw new Error("invalid_owner_dm");
  return dm.id;
}

const escapeSlack = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const unescapeSlack = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

// A non-clickable URL can still disclose its signature in the ledger, a code sample or a notification.
export function redactSensitiveLinks(text: string, c: RelayConfig): string {
  return text.replace(/https?:\/\/[^\s<>`，。；！？）]+/giu, raw => {
    let decoded = raw;
    for (let i = 0; i < 2; i++) {
      decoded = decoded.replace(/%([\da-f]{2})/giu, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
    if (unsafeOwnerText(raw, c) || unsafeOwnerText(decoded, c) || /^https?:\/\/[^/]*@/iu.test(decoded) ||
        /[?&#;](?:amp;)?(?:[^?&#;=]*token|authorization|api[_-]?key|password|sig(?:nature)?|auth|x-amz-signature)=/iu.test(decoded))
      return "（敏感链接已隐藏）";
    return raw;
  });
}

// Validate the original spelling before URL parsing can normalize ports or dot segments.
// Public Sites reports need only a clean path and an optional section anchor.
const reportSite = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ricalei0617\.chatgpt\.site(?:\/[a-zA-Z0-9._~/-]*)?(?:#[a-zA-Z0-9._~-]+)?$/u;
function isReportUrl(raw: string, c?: RelayConfig): boolean {
  return raw.length <= 240 && reportSite.test(raw) &&
    !/\/\.{1,2}(?:\/|#|$)/u.test(raw) && URL.canParse(raw) && !hasSecret(raw, c);
}

// Skip code, Slack syntax and unsupported Markdown links as units. A redacted target can lose
// its closing parenthesis, so stop at whitespace before the next bare URL.
const detailTokens = /```[\s\S]*?(?:```|$)|`[^`\r\n]*`|&lt;[^\n]*?&gt;|\[([^\]\r\n`]{1,200})\]\((https:\/\/[^\s()`]+)\)|\[(?:[^\[\]\r\n]|\[[^\[\]\r\n]*\])*\]\([^\s)]*\)?|(?<![\w=/])https:\/\/[^\s`，。；！？）]+/giu;
const bareTarget = (token: string) => /\/\.{1,2}[.,;)\]]*$/u.test(token) ? token : token.replace(/[.,;)\]]+$/u, "");

// During a handoff the new round can still carry the Router's receipt hash and details.
const canShowResult = (item: LedgerItem) => !item.blocked && item.status !== "open" && item.status !== "running";

function firstReport(item: LedgerItem, c?: RelayConfig) {
  if (!canShowResult(item) || item.executor !== "chief") return;
  if (typeof item.reportUrl === "string" && isReportUrl(item.reportUrl, c)) return item.reportUrl;
  if (!item.resultHash) return;
  for (const text of [item.summary, item.details]) {
    if (!text || !text.includes(".ricalei0617.chatgpt.site")) continue;
    for (const [token, label, target] of escapeSlack(text).matchAll(detailTokens)) {
      if (!target && !token.startsWith("https://")) continue;
      if (label && /[|`<>]/u.test(unescapeSlack(label))) continue;
      const url = target ?? bareTarget(token);
      if (isReportUrl(url, c)) return url;
    }
  }
}

function detailLink(target: string, label: string | undefined, c: RelayConfig) {
  const raw = unescapeSlack(target);
  if (!/^https:\/\/[a-z0-9.-]+(?:[/?#]|$)/iu.test(raw) || /[\\<>|`\s]/u.test(raw) ||
      !URL.canParse(raw) || (label && /[|`<>]/u.test(unescapeSlack(label)))) return;
  const url = new URL(raw);
  const host = url.hostname;
  const github = host === "github.com" && /^\/(?:MoeGolibrary|ricalei)\/[^/]+/iu.test(url.pathname);
  const report = isReportUrl(raw, c);
  if (!(github || report || host === "multica.devops.moego.dev" || /^(?:[a-z0-9-]+\.)*sentry\.io$/u.test(host) ||
      (/^(?:[a-z0-9-]+\.)+slack\.com$/u.test(host) && /^\/archives\/[CG][A-Z0-9]+\/p\d+\/?$/u.test(url.pathname)) ||
      /^(?:[a-z0-9-]+\.)+atlassian\.net$/u.test(host) || host === "app.datadoghq.com")) return;
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return; }
  if (unsafeOwnerText(decoded, c) || /[?&#;](?:[^?&#;=]*token|authorization|api[_-]?key|password|signature)=/iu.test(decoded) ||
      /[\\<>|\u0000-\u001f]|\/\.{1,2}(?:\/|$)/u.test(decoded)) return;
  const pr = github && /\/pull\/([1-9]\d*)$/u.exec(url.pathname);
  const title = label?.trim() || (pr ? "PR #" + pr[1] : report ? "📊 验收报告" : target);
  const link = "<" + target + "|" + title + ">";
  return link.length <= 2800 ? link : undefined;
}

export function detailText(result: Pick<ChiefResult, "details" | "draftReply">): string {
  return [result.details, result.draftReply && "回复草稿（未发送）\n" + result.draftReply].filter(Boolean).join("\n\n");
}

export function formatDetailMrkdwn(text: string, c: RelayConfig): string | undefined {
  if (cardSummary(text, c) === undefined) return;
  // Escape first. Only this pass may introduce Slack control characters. Code and manual links stay literal.
  const escaped = escapeSlack(redactSensitiveLinks(text, c));
  const format = (part: string, start: number) => {
    const prefix = start && escaped[start - 1] !== "\n" ? " " : "";
    return (prefix + part).replace(/^(?:##|###)[ \t]+(.+)$/gmu, "*$1*")
      .replace(/\*\*([^*\r\n]+)\*\*/gu, "*$1*").replace(/^([ \t]*)-[ \t]+/gmu, "$1• ").slice(prefix.length);
  };
  let rendered = "", start = 0;
  for (const match of escaped.matchAll(detailTokens)) {
    const [token, label, target] = match;
    rendered += format(escaped.slice(start, match.index), start);
    if (target) rendered += detailLink(target, label, c) ?? token;
    else if (/^https:/iu.test(token)) {
      const bare = bareTarget(token);
      rendered += (detailLink(bare, undefined, c) ?? bare) + token.slice(bare.length);
    } else rendered += token;
    start = match.index + token.length;
  }
  rendered += format(escaped.slice(start), start);
  // A link label can expose a credential that was split by Markdown syntax.
  const visible = unescapeSlack(rendered.replace(/<[^<>|]+\|([^<>]*)>/gu, "$1"));
  if (!hasSecret(rendered, c) && cardSummary(visible, c) !== undefined) return rendered;
}

export function splitDetail(text: string): string[] {
  const parts: string[] = [];
  const limit = 2800;
  let part = "";
  const flush = () => { if (part) parts.push(part); part = ""; };
  function appendPlain(plainText: string, fence = "") {
    const room = limit - 2 * fence.length;
    while (plainText) {
      if (plainText.length <= room - part.length) {
        part += fence + plainText + fence;
        return;
      }
      const space = room - part.length;
      let cut = plainText.lastIndexOf("\n\n", space - 2) + 2;
      if (cut < 2 || cut < space / 2) cut = plainText.lastIndexOf("\n", space - 1) + 1;
      if (!cut && part) { flush(); continue; }
      if (!cut || cut > space) cut = space;
      if (/[\uD800-\uDBFF]/u.test(plainText.charAt(cut - 1))) cut--;
      const amp = plainText.lastIndexOf("&", cut - 1);
      if (amp >= 0 && /^&(?:amp|lt|gt);/u.test(plainText.slice(amp)) && plainText.indexOf(";", amp) >= cut) cut = amp;
      part += fence + plainText.slice(0, cut) + fence;
      flush();
      plainText = plainText.slice(cut);
    }
  }
  let start = 0;
  for (const match of text.matchAll(/<[^<>]+>|```[\s\S]*?```|`[^`\n]*`/gu)) {
    appendPlain(text.slice(start, match.index));
    const token = match[0];
    if (part.length + token.length > limit) flush();
    if (token.length <= limit) part += token;
    else {
      const fence = token.startsWith("```") ? "```" : "`";
      appendPlain(token.slice(fence.length, -fence.length), fence);
    }
    start = match.index + token.length;
  }
  appendPlain(text.slice(start));
  flush();
  return parts;
}

export async function updateProgressCard(c: RelayConfig, item: LedgerItem, fetchImpl: typeof fetch) {
  if (!item.dmChannelId || !item.dmMessageTs) return;
  await slack(c, "chat.update", {
    channel: item.dmChannelId, ts: item.dmMessageTs, ...card(item, c), unfurl_links: false, unfurl_media: false,
  }, fetchImpl);
}

export async function syncCard(c: RelayConfig, ledger: ChiefLedger, item: LedgerItem, fetchImpl: typeof fetch) {
  // Manual closure drops resultHash. Keep only the verified report, never infer it from an archived preview.
  const report = firstReport(item, c);
  if (report && report !== item.reportUrl) {
    item.reportUrl = report;
    await ledger.save(item);
  }
  await ledger.index(item);
  const channel = await openOwnerDm(c, fetchImpl);
  if (item.dmChannelId && channel !== item.dmChannelId) throw new Error("invalid_owner_dm");
  item.dmChannelId = channel;
  const hash = replyHash(item, c);
  const verifiedRoom = !!hash && await internalRoom(c, item.channelId, fetchImpl);
  const body = { channel, ...card(item, c, verifiedRoom), unfurl_links: false, unfurl_media: false };
  if (!item.dmMessageTs) {
    const recovering = !!item.posting;
    item.dmMessageTs = await postOnce(c, ledger, item, "chief_" + item.id, body, fetchImpl);
    item.posting = undefined;
    await ledger.save(item);
    await ledger.index(item);
    if (recovering) await slack(c, "chat.update", { ...body, ts: item.dmMessageTs }, fetchImpl);
  } else {
    await slack(c, "chat.update", { ...body, ts: item.dmMessageTs }, fetchImpl);
  }
  const preview = verifiedRoom && hash ? previewKey(item, hash) : undefined;
  if (preview !== item.replyPreview) {
    item.replyPreview = preview;
    await ledger.save(item);
  }
  const text = detailText(item);
  const key = "detail_" + digest([item.id, item.revision, text].join(":"));
  if (canShowResult(item) && text && item.resultHash) {
    if (item.postedDetail === key) return;
    const rendered = formatDetailMrkdwn(text, c);
    if (!rendered) throw new Error("secret_blocked");
    const parts = splitDetail(rendered);
    // Reserve one of Slack's 50 blocks for the links. Never cut through a link or code fence.
    if (parts.length > 49) parts.splice(48, parts.length - 48, "…（详情过长，后续内容已省略）");
    await postOnce(c, ledger, item, key, {
      channel, thread_ts: item.dmMessageTs, text: "助理详情", unfurl_links: false, unfurl_media: false,
      blocks: [...parts.map((part, i) => ({
        type: "section", block_id: i ? key + "_" + i : key, text: mrkdwn(part),
      })), cardLinks(item, c)],
    }, fetchImpl);
    item.posting = undefined;
    item.postedDetail = key;
    await ledger.save(item);
  }
}
