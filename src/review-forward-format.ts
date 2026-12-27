export const REVIEW_FORWARD_ACTION_PREFIX = "fintech_forward_pr_review";
export const REVIEW_FORWARD_DONE_PREFIX = "fintech_forward_pr_done";

export const VALID_PR_URL_RE =
  /^https:\/\/github\.com\/MoeGolibrary\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/;
const ALLOWED_MULTICA_HOST = "multica.devops.moego.dev";
const MAX_BATCH_PRS = 5;
export const ALLOWED_REVIEW_GROUPS = new Set(["fintech-front-end", "fintech-back-end"] as const);
export type ReviewGroupHandle = "fintech-front-end" | "fintech-back-end";
export const DEFAULT_BACKEND_SUBTEAM_ID = "S07L9RD5UF2";
export const DEFAULT_BACKEND_SUBTEAM_HANDLE = "fintech-back-end";
const SUBTEAM_ID_RE = /^S[A-Z0-9]+$/u;
const SUBTEAM_HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function validOr(raw: string | undefined, re: RegExp, fallback: string): string {
  const v = (raw ?? "").trim();
  return re.test(v) ? v : fallback;
}

export function resolveReviewSubteam(
  opts: { subteamId: string; subteamHandle: string; backendSubteamId?: string; backendSubteamHandle?: string },
  reviewGroup?: ReviewGroupHandle,
): { subteamId: string; subteamHandle: string } {
  if (reviewGroup === "fintech-back-end") {
    return {
      subteamId: validOr(opts.backendSubteamId, SUBTEAM_ID_RE, DEFAULT_BACKEND_SUBTEAM_ID),
      subteamHandle: validOr(opts.backendSubteamHandle, SUBTEAM_HANDLE_RE, DEFAULT_BACKEND_SUBTEAM_HANDLE),
    };
  }
  return {
    subteamId: validOr(opts.subteamId, SUBTEAM_ID_RE, "S072KGYD1AB"),
    subteamHandle: validOr(opts.subteamHandle, SUBTEAM_HANDLE_RE, "fintech-front-end"),
  };
}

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

export interface ReviewForwardPrItem {
  pr_url: string;
  pr_repo: string;
  pr_num: string;
  is_draft: boolean;
  summary?: string;
}

export interface ReviewForwardBatch {
  prs: ReviewForwardPrItem[];
  pr_source?: string;
  review_group?: ReviewGroupHandle;
  short_id?: string;
  ident?: string;
  multica_url?: string;
  sentry_url?: string;
}

export function sanitizeHttpsUrl(
  raw: string | undefined,
  allowHost: (host: string) => boolean,
): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" || u.username || u.password || !allowHost(u.hostname.toLowerCase())) {
      return undefined;
    }
    return u.toString();
  } catch {
    return undefined;
  }
}

export function escapeSlackMrkdwn(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function numericId(value: unknown): string {
  if (typeof value === "string") return value;
  return Number.isSafeInteger(value) ? String(value) : "";
}

function shortLabel(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]+$/.test(value) &&
    value !== "." && !value.includes("..") ? value : undefined;
}

function parseSinglePrEntry(entry: unknown): ReviewForwardPrItem | null {
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;
  let prUrl: string;
  if ("pr_url" in obj) {
    if (typeof obj.pr_url !== "string") return null;
    prUrl = obj.pr_url.trim().replace(/\/+$/, "");
  } else {
    const n = numericId(obj.n);
    const repo = shortLabel(obj.r);
    if (!repo || !/^[1-9][0-9]*$/.test(n)) return null;
    prUrl = `https://github.com/MoeGolibrary/${repo}/pull/${n}`;
  }
  const m = VALID_PR_URL_RE.exec(prUrl);
  if (!m || m[1] === "." || m[1]!.includes("..")) return null;
  const summary = obj.summary ?? obj.s;
  return {
    pr_url: prUrl,
    pr_repo: m[1]!,
    pr_num: m[2]!,
    is_draft: Boolean(obj.is_draft ?? obj.d),
    summary: typeof summary === "string" ? summary.trim().slice(0, 500) : undefined,
  };
}

export function parseReviewForwardBatch(rawValue: string | undefined): ReviewForwardBatch | null {
  let raw: unknown;
  try {
    raw = JSON.parse(rawValue ?? "{}");
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const prs: ReviewForwardPrItem[] = [];
  const seen = new Set<string>();
  const entries = "prs" in obj ? obj.prs : obj.p;
  if (entries !== undefined) {
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_BATCH_PRS) return null;
    for (const entry of entries) {
      const parsed = parseSinglePrEntry(entry);
      if (!parsed) return null;
      if (!seen.has(parsed.pr_url)) {
        seen.add(parsed.pr_url);
        prs.push(parsed);
      }
    }
  } else {
    const parsed = parseSinglePrEntry(obj);
    if (!parsed) return null;
    prs.push(parsed);
  }
  if (prs.length === 0) return null;

  const rawGroup = obj.review_group;
  let reviewGroup: ReviewGroupHandle | undefined;
  if (rawGroup !== undefined && rawGroup !== null && rawGroup !== "") {
    if (typeof rawGroup !== "string") return null;
    const normalized = rawGroup.trim().toLowerCase();
    if (!ALLOWED_REVIEW_GROUPS.has(normalized as ReviewGroupHandle)) return null;
    reviewGroup = normalized as ReviewGroupHandle;
  }

  const source = obj.pr_source ?? (obj.src === "r" ? "resolver" : undefined);
  const shortId = obj.short_id ?? shortLabel(obj.sid);
  const ident = obj.ident ?? shortLabel(obj.id);
  const si = numericId(obj.si);
  const multica = obj.multica_url ?? (typeof obj.m === "string" && /^[A-Za-z0-9_-]{4,80}$/.test(obj.m)
    ? `https://${ALLOWED_MULTICA_HOST}/finance/issues/${obj.m}` : undefined);
  const sentry = obj.sentry_url ?? (/^[1-9][0-9]{0,20}$/.test(si)
    ? `https://moego-ey.sentry.io/issues/${si}/` : undefined);
  return {
    prs,
    pr_source: typeof source === "string" ? source.slice(0, 32) : undefined,
    review_group: reviewGroup,
    short_id: typeof shortId === "string" ? shortId.slice(0, 120) : undefined,
    ident: typeof ident === "string" ? ident.slice(0, 40) : undefined,
    multica_url: sanitizeHttpsUrl(
      typeof multica === "string" ? multica : undefined,
      (h) => h === ALLOWED_MULTICA_HOST,
    ),
    sentry_url: sanitizeHttpsUrl(
      typeof sentry === "string" ? sentry : undefined,
      (h) => h === "sentry.io" || h.endsWith(".sentry.io"),
    ),
  };
}

function buildIssueContextElements(batch: Pick<ReviewForwardBatch, "short_id" | "ident" | "multica_url" | "sentry_url">): unknown[] {
  const shortId = (batch.short_id ?? "").trim();
  const ident = (batch.ident ?? "").trim();
  const elems: unknown[] = [
    { type: "text", text: "关联问题：", style: { bold: true } },
    { type: "text", text: `${shortId || "FinTech PR"}（` },
  ];
  let linksAdded = false;
  if (ident && batch.multica_url) {
    elems.push({ type: "link", url: batch.multica_url, text: ident });
    linksAdded = true;
  }
  if (batch.sentry_url) {
    if (linksAdded) elems.push({ type: "text", text: " ｜ " });
    elems.push({ type: "link", url: batch.sentry_url, text: "Sentry" });
    linksAdded = true;
  }
  if (!linksAdded) elems.push({ type: "text", text: "见 PR 描述" });
  elems.push({ type: "text", text: "）" });
  return elems;
}

export function buildReviewForwardMessage(
  item: ReviewForwardButtonValue,
  opts: { subteamId: string; subteamHandle: string; clickerUserId?: string },
): { text: string; blocks: unknown[] } {
  const draftTag = item.is_draft ? " [Draft]" : "";
  const aiTag = item.pr_source === "resolver" ? " · 🤖 Bug Resolver" : "";
  const summary = (item.summary ?? "").trim() || "自动闭环生成的修复 PR，请协助 Review。";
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
  const blocks = [
    {
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: line1Elems },
        {
          type: "rich_text_list",
          style: "bullet",
          elements: [bullet1, { type: "rich_text_section", elements: buildIssueContextElements(item) }],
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

export function buildBatchReviewForwardMessage(
  batch: ReviewForwardBatch,
  opts: { subteamId: string; subteamHandle: string; clickerUserId?: string },
): { text: string; blocks: unknown[] } {
  if (batch.prs.length === 1) {
    const only = batch.prs[0]!;
    return buildReviewForwardMessage(
      {
        pr_url: only.pr_url,
        pr_num: only.pr_num,
        is_draft: only.is_draft,
        summary: only.summary,
        pr_source: batch.pr_source,
        short_id: batch.short_id,
        ident: batch.ident,
        multica_url: batch.multica_url,
        sentry_url: batch.sentry_url,
      },
      opts,
    );
  }

  const aiTag = batch.pr_source === "resolver" ? " · 🤖 Bug Resolver" : "";
  const line1Elems: unknown[] = [
    { type: "text", text: `合并 Review（${batch.prs.length} 个 PR）${aiTag} `, style: { bold: true } },
    { type: "usergroup", usergroup_id: opts.subteamId },
    { type: "text", text: " 请帮忙一起 Review，PTAL～" },
  ];
  if (opts.clickerUserId) {
    line1Elems.push(
      { type: "text", text: "（由 " },
      { type: "user", user_id: opts.clickerUserId },
      { type: "text", text: " 发起）" },
    );
  }

  const listItems: unknown[] = batch.prs.map((pr) => {
    const elems: unknown[] = [
      { type: "link", url: pr.pr_url, text: `${pr.pr_repo}#${pr.pr_num}` },
    ];
    if (pr.is_draft) elems.push({ type: "text", text: " [Draft]" });
    const summary = (pr.summary ?? "").trim();
    if (summary) elems.push({ type: "text", text: `：${summary}` });
    return { type: "rich_text_section", elements: elems };
  });
  listItems.push({ type: "rich_text_section", elements: buildIssueContextElements(batch) });

  const blocks = [
    {
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: line1Elems },
        { type: "rich_text_list", style: "bullet", elements: listItems },
      ],
    },
  ];
  const fallbackLines = [
    `合并 Review（${batch.prs.length} 个 PR）${aiTag} <!subteam^${opts.subteamId}> 请帮忙一起 Review，PTAL～`,
    ...batch.prs.map(
      (pr) => `- ${pr.pr_url}${pr.is_draft ? " [Draft]" : ""}${pr.summary ? `：${escapeSlackMrkdwn(pr.summary)}` : ""}`,
    ),
    `- 关联问题：${escapeSlackMrkdwn(batch.short_id || "PR")}（${escapeSlackMrkdwn(batch.ident || opts.subteamHandle)}）`,
  ];
  return { text: fallbackLines.join("\n"), blocks };
}

export function markButtonForwardedWithLabel(
  blocks: unknown[] | undefined,
  actionId: string,
  doneText: string,
  doneSuffix: string,
): unknown[] | undefined {
  if (!Array.isArray(blocks) || blocks.length === 0) return undefined;
  let changed = false;
  const makeDoneBtn = (rawValue: unknown) => ({
    type: "button",
    action_id: `${REVIEW_FORWARD_DONE_PREFIX}:${doneSuffix}`,
    text: { type: "plain_text", text: doneText.slice(0, 75), emoji: true },
    value: typeof rawValue === "string" ? rawValue : doneSuffix,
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

export function markActionButtonForwarded(
  blocks: unknown[] | undefined,
  actionId: string,
  prNum: string,
  prRepo?: string,
): unknown[] | undefined {
  const doneSuffix = prRepo ? `${prRepo}:${prNum}` : prNum;
  return markButtonForwardedWithLabel(blocks, actionId, `✅ 已转发 PR #${prNum}`, doneSuffix);
}
