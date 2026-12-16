import type { RelayConfig } from "./config.js";
import { type ChiefLedger, type LedgerItem, cardSummary, finished, safePrUrls, tsPattern } from "./chief-ledger.js";
import { assertSafe } from "./secret-scan.js";
import { digest } from "./thread-router.js";

interface SlackResponse {
  team_id?: string;
  user_id?: string;
  bot_id?: string;
  channel?: string | { id?: string; user?: string };
  ts?: string;
  ok?: boolean;
  messages?: { ts: string; user: string; blocks?: { block_id?: string }[] }[];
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
    body: read ? undefined : serialized, signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw new Error("slack_unavailable");
  const result = await response.json() as SlackResponse;
  if (result.ok === false) throw new Error("slack_rejected");
  if (result.ok !== true) throw new Error("slack_unavailable");
  return result;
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

function cardLinks(item: LedgerItem): string {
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
  if (item.permalink.length <= 400 && slackPermalink.test(item.permalink))
    links.push(`<${item.permalink}|💬 查看原消息>`);
  return links.join(" · ") || "查看原消息";
}

export function card(item: LedgerItem, c?: RelayConfig) {
  const title = titles[item.entryType] + " · " + labels[item.status];
  const heading = `${icons[item.status]} *${title}*  \`${item.tier}\``;
  const summary = cardSummary(item.summary, c) ?? "敏感内容已拦截";
  const actions = [
    ["done", "我已办完"], ["dismiss", "忽略归档"], ["revise", "补充说明"], ["handoff", "交给助理"],
  ].filter(([key]) => !item.blocked || key === "done" || key === "dismiss");
  return {
    text: title + " · " + item.tier,
    blocks: [
      { type: "section", block_id: "chief_" + item.id, text: mrkdwn(heading + "\n" + summary) },
      { type: "context", elements: [mrkdwn(cardLinks(item))] },
      ...(finished(item) ? [] : [{ type: "actions", elements: actions.map(([key, label]) => ({
        type: "button", action_id: "chief_item_" + key, text: plain(label), value: item.id + ":" + item.revision,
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

export async function syncCard(c: RelayConfig, ledger: ChiefLedger, item: LedgerItem, fetchImpl: typeof fetch) {
  await ledger.index(item);
  const channel = await openOwnerDm(c, fetchImpl);
  if (item.dmChannelId && channel !== item.dmChannelId) throw new Error("invalid_owner_dm");
  item.dmChannelId = channel;
  const body = { channel, ...card(item, c), unfurl_links: false, unfurl_media: false };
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
  const text = [item.details, item.draftReply && "回复草稿（未发送）\n" + item.draftReply].filter(Boolean).join("\n\n");
  const key = "detail_" + digest([item.id, item.revision, text].join(":"));
  if (text && item.resultHash) {
    if (item.postedDetail === key) return;
    assertSafe(text, c);
    await postOnce(c, ledger, item, key, {
      channel, thread_ts: item.dmMessageTs, text: "助理详情", unfurl_links: false, unfurl_media: false,
      blocks: text.match(/[\s\S]{1,2800}/gu)!.map((part, i) => ({
        type: "section", block_id: i ? key + "_" + i : key, text: plain(part),
      })),
    }, fetchImpl);
    item.posting = undefined;
    item.postedDetail = key;
    await ledger.save(item);
  }
}
