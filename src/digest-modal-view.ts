import { createHash } from "node:crypto";
import { SENTRY_ACTION_DONE_PREFIX, SENTRY_ACTION_PREFIX } from "./sentry-api.js";
import { REVIEW_FORWARD_ACTION_PREFIX, REVIEW_FORWARD_DONE_PREFIX } from "./review-forward-format.js";
import {
  loadDigestSnapshot,
  updateSnapshotItemState,
  VALID_DIGEST_GROUPS,
  type DigestGroupKey,
  type DigestSnapshot,
  type DigestSnapshotItem,
} from "./digest-snapshot.js";
import type { ThreadStore } from "./thread-store.js";

export const DIGEST_MODAL_OPEN_ACTION_ID = "fintech_digest_modal_open";
export const DIGEST_MODAL_FILTER_GROUP_ACTION_ID = "fintech_digest_modal_filter_group";
export const DIGEST_MODAL_FILTER_OWNER_ACTION_ID = "fintech_digest_modal_filter_owner";
export const DIGEST_MODAL_CALLBACK_ID = "fintech_digest_modal";
export const MAX_MODAL_RENDERED_ITEMS = 30;
export const GROUP_ORDER: DigestGroupKey[] = ["remind", "pr", "decision", "fixing", "investigating", "observing"];

const DEFAULT_SENTRY_ORG = "moego-ey";
const DEFAULT_MULTICA_WEB_BASE = "https://multica.devops.moego.dev/finance";
const SLACK_TS_RE = /^\d{1,12}\.\d{1,9}$/;
const CHANNEL_ID_RE = /^[CG][A-Z0-9]+$/u;

const GROUP_LABELS: Record<DigestGroupKey, string> = {
  remind: "🔔 待扭转",
  pr: "🔀 待合入 PR",
  decision: "🙋 待决策",
  fixing: "🛠️ 自动修复中",
  investigating: "🔍 定位中",
  observing: "👀 观察中",
};

const SENTRY_SELECT_OPTIONS = [
  ["r", "✅ 已解决"],
  ["rnr", "🚀 下个版本已解决"],
  ["ae", "📈 激增时再现"],
  ["a10", "🔕 10 次后再现"],
  ["af", "📦 永久归档"],
] as const;

export interface DigestModalMeta {
  viewId: string;
  snapshotId: string;
  group: "all" | DigestGroupKey;
  owner: string;
  channelId?: string;
  receiptThreadTs?: string;
}

function escapeSlackMrkdwn(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function splitOwners(owner: string): string[] {
  return owner.split("/").map((s) => s.trim()).filter(Boolean);
}

export function parseDigestModalMeta(
  view: { id?: string; callback_id?: string; private_metadata?: string } | undefined,
): DigestModalMeta | null {
  if (!view || view.callback_id !== DIGEST_MODAL_CALLBACK_ID || !view.id || !view.private_metadata) return null;
  try {
    const raw = JSON.parse(view.private_metadata) as Record<string, unknown>;
    const snapshotId = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!/^[a-f0-9]{8,32}$/i.test(snapshotId)) return null;
    const rawGroup = typeof raw.g === "string" ? raw.g : "all";
    const group: "all" | DigestGroupKey =
      rawGroup === "all" || VALID_DIGEST_GROUPS.has(rawGroup as DigestGroupKey)
        ? (rawGroup as "all" | DigestGroupKey)
        : "all";
    const owner = typeof raw.o === "string" && raw.o.trim() ? raw.o.trim().slice(0, 48) : "all";
    const channelId = typeof raw.c === "string" && CHANNEL_ID_RE.test(raw.c) ? raw.c : undefined;
    const receiptThreadTs = typeof raw.t === "string" && SLACK_TS_RE.test(raw.t) ? raw.t : undefined;
    return { viewId: view.id, snapshotId, group, owner, channelId, receiptThreadTs };
  } catch {
    return null;
  }
}

function encodeSentryOptionValue(op: string, item: DigestSnapshotItem): string {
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

function buildModalPrButton(
  item: DigestSnapshotItem,
  sentryOrg: string,
  multicaWebBase: string,
): Record<string, unknown> | null {
  if (item.prs.length === 0) return null;
  if (item.prDoneText) {
    return {
      type: "button",
      action_id: `${REVIEW_FORWARD_DONE_PREFIX}:modal:${item.sentryId}`,
      text: { type: "plain_text", text: item.prDoneText.slice(0, 75), emoji: true },
      value: item.sentryId,
    };
  }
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
      text: {
        type: "plain_text",
        text: `确认将 ${item.prs.length} 个 PR（${numsLabel}${draftNote}）合并转发到 fintech-eng 群并提醒前端团队 Review？`.slice(0, 280),
      },
      confirm: { type: "plain_text", text: "确认转发" },
      deny: { type: "plain_text", text: "取消" },
    },
  };
}

export function buildDigestModalView(
  snapshot: DigestSnapshot,
  opts: {
    group: "all" | DigestGroupKey;
    owner: string;
    channelId?: string;
    receiptThreadTs?: string;
    sentryOrg?: string;
    multicaWebBase?: string;
    notice?: string;
  },
): Record<string, unknown> {
  const sentryOrg = opts.sentryOrg || DEFAULT_SENTRY_ORG;
  const multicaWebBase = opts.multicaWebBase || DEFAULT_MULTICA_WEB_BASE;
  const counts = new Map<DigestGroupKey, number>();
  const ownerSet = new Set<string>();
  for (const it of snapshot.items) {
    counts.set(it.group, (counts.get(it.group) ?? 0) + 1);
    for (const name of splitOwners(it.owner)) ownerSet.add(name);
  }

  const groupOptions = [
    { text: { type: "plain_text", text: `全部板块 (${snapshot.items.length})`, emoji: true }, value: "all" },
  ];
  for (const g of GROUP_ORDER) {
    const cnt = counts.get(g) ?? 0;
    if (cnt > 0) {
      groupOptions.push({ text: { type: "plain_text", text: `${GROUP_LABELS[g]} (${cnt})`, emoji: true }, value: g });
    }
  }
  const activeGroupOption = groupOptions.find((o) => o.value === opts.group) ?? groupOptions[0]!;
  const effectiveGroup = activeGroupOption.value as "all" | DigestGroupKey;

  const ownerOptions: Array<{ text: { type: string; text: string; emoji: boolean }; value: string }> = [
    { text: { type: "plain_text", text: "全部负责人", emoji: true }, value: "all" },
  ];
  const seenOwnerVals = new Set<string>(["all"]);
  for (const name of [...ownerSet].slice(0, 80)) {
    const encoded = `o:${name}`.slice(0, 75);
    if (seenOwnerVals.has(encoded)) continue;
    seenOwnerVals.add(encoded);
    ownerOptions.push({ text: { type: "plain_text", text: `👤 ${name}`.slice(0, 75), emoji: true }, value: encoded });
  }
  const encodedTargetOwner = opts.owner === "all" ? "all" : `o:${opts.owner}`.slice(0, 75);
  const activeOwnerOption = ownerOptions.find((o) => o.value === encodedTargetOwner) ?? ownerOptions[0]!;
  const effectiveOwner = activeOwnerOption.value === "all" ? "all" : activeOwnerOption.value.slice(2);

  const filtered = snapshot.items.filter((it) => {
    const gOk = effectiveGroup === "all" || it.group === effectiveGroup;
    const oOk = effectiveOwner === "all" || splitOwners(it.owner).includes(effectiveOwner);
    return gOk && oOk;
  });
  const shown = filtered.slice(0, MAX_MODAL_RENDERED_ITEMS);

  const blocks: unknown[] = [
    {
      type: "actions",
      elements: [
        {
          type: "static_select",
          action_id: DIGEST_MODAL_FILTER_GROUP_ACTION_ID,
          initial_option: activeGroupOption,
          options: groupOptions,
        },
        {
          type: "static_select",
          action_id: DIGEST_MODAL_FILTER_OWNER_ACTION_ID,
          initial_option: activeOwnerOption,
          options: ownerOptions,
        },
      ],
    },
  ];

  if (opts.notice) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: opts.notice.slice(0, 1500) }] });
  }
  if (shown.length === 0) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: "_当前筛选条件下暂无条目，请切换上方板块或负责人。_" },
    });
  }

  for (const item of shown) {
    const links: string[] = [];
    if (item.ident && item.multicaIssueId) links.push(`<${multicaWebBase}/issues/${item.multicaIssueId}|${item.ident}>`);
    links.push(`<https://${sentryOrg}.sentry.io/issues/${item.sentryId}/|Sentry>`);
    for (const pr of item.prs.slice(0, 3)) {
      links.push(`<https://github.com/MoeGolibrary/${pr.repo}/pull/${pr.num}|${pr.isDraft ? `Draft PR #${pr.num}` : `PR #${pr.num}`}>`);
    }
    const header = `• *${escapeSlackMrkdwn(item.shortId)}* · 负责人：*${escapeSlackMrkdwn(item.owner)}*（${links.join(" ｜ ")}）`;
    const detailPart = item.detail ? `\n${escapeSlackMrkdwn(item.detail.slice(0, 500))}` : "";
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `${header}${detailPart}`.slice(0, 2900) } });

    const elements: unknown[] = [];
    const prBtn = buildModalPrButton(item, sentryOrg, multicaWebBase);
    if (prBtn) elements.push(prBtn);
    if (item.sentryDoneText) {
      elements.push({
        type: "button",
        action_id: `${SENTRY_ACTION_DONE_PREFIX}:${item.sentryId}`,
        text: { type: "plain_text", text: item.sentryDoneText.slice(0, 75), emoji: true },
        value: `${item.sentryDoneOp ?? "r"}|${item.sentryId}`,
      });
    } else {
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
          text: { type: "plain_text", text: `确认对 ${label} 执行所选 Sentry 状态变更？`.slice(0, 280) },
          confirm: { type: "plain_text", text: "确认执行" },
          deny: { type: "plain_text", text: "取消" },
        },
      });
    }
    blocks.push({ type: "actions", elements });
  }

  if (filtered.length > shown.length) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `当前展示前 ${shown.length} 条（共 ${filtered.length} 条），可用上方板块或负责人筛选查看其余条目。` }],
    });
  }

  return {
    type: "modal",
    callback_id: DIGEST_MODAL_CALLBACK_ID,
    title: { type: "plain_text", text: "FinTech 快捷处置面板", emoji: true },
    close: { type: "plain_text", text: "关闭", emoji: true },
    private_metadata: JSON.stringify({
      id: snapshot.id,
      g: effectiveGroup,
      o: effectiveOwner,
      ...(opts.channelId ? { c: opts.channelId } : {}),
      ...(opts.receiptThreadTs ? { t: opts.receiptThreadTs } : {}),
    }),
    blocks,
  };
}

export async function updateDigestModalView(opts: {
  botToken: string;
  fetchImpl: typeof fetch;
  viewId: string;
  view: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<void> {
  const resp = await opts.fetchImpl("https://slack.com/api/views.update", {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${opts.botToken}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ view_id: opts.viewId, view: opts.view }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 2_000),
  });
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resp.ok || !data.ok) throw new Error(`slack_views_update_error:${String(data.error ?? resp.status)}`);
}

export async function refreshDigestModal(opts: {
  store: ThreadStore | undefined;
  botToken: string;
  fetchImpl: typeof fetch;
  meta: DigestModalMeta;
  notice?: string;
  sentryOrg?: string;
  timeoutMs?: number;
  updater?: (item: DigestSnapshotItem) => boolean;
}): Promise<void> {
  const snap = opts.updater
    ? await updateSnapshotItemState(opts.store, opts.meta.snapshotId, opts.updater).catch(() => null)
    : await loadDigestSnapshot(opts.store, opts.meta.snapshotId).catch(() => null);
  if (!snap) return;
  const view = buildDigestModalView(snap, {
    group: opts.meta.group,
    owner: opts.meta.owner,
    channelId: opts.meta.channelId,
    receiptThreadTs: opts.meta.receiptThreadTs,
    sentryOrg: opts.sentryOrg,
    notice: opts.notice,
  });
  await updateDigestModalView({
    botToken: opts.botToken,
    fetchImpl: opts.fetchImpl,
    viewId: opts.meta.viewId,
    view,
    timeoutMs: Math.max(1_000, opts.timeoutMs ?? 2_000),
  });
}
