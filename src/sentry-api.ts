export const SENTRY_ACTION_PREFIX = "fintech_sentry_action";
export const SENTRY_ACTION_DONE_PREFIX = "fintech_sentry_action_done";

export type SentryActionOp = "r" | "rnr" | "ae" | "a10" | "af";

export interface OpSpec {
  readonly label: string;
  readonly doneButtonText: string;
  readonly multicaStatus: "done" | "cancelled";
  readonly payload: Record<string, unknown>;
}

export const OP_SPECS: Record<SentryActionOp, OpSpec> = {
  r: {
    label: "已解决",
    doneButtonText: "✅ 已解决",
    multicaStatus: "done",
    payload: { status: "resolved", statusDetails: {} },
  },
  rnr: {
    label: "下个版本已解决",
    doneButtonText: "🚀 下版已解决",
    multicaStatus: "done",
    payload: { status: "resolved", statusDetails: { inNextRelease: true } },
  },
  ae: {
    label: "归档至激增时再现",
    doneButtonText: "📈 已归档(激增)",
    multicaStatus: "cancelled",
    payload: { status: "ignored", substatus: "archived_until_escalating", statusDetails: {} },
  },
  a10: {
    label: "归档至 10 次后再出现",
    doneButtonText: "🔕 已归档(10次后)",
    multicaStatus: "cancelled",
    payload: {
      status: "ignored",
      substatus: "archived_until_condition_met",
      statusDetails: { ignoreCount: 10 },
    },
  },
  af: {
    label: "永久归档",
    doneButtonText: "📦 已永久归档",
    multicaStatus: "cancelled",
    payload: { status: "ignored", substatus: "archived_forever", statusDetails: {} },
  },
};

export interface SentryIssueData {
  id?: string | number;
  shortId?: string;
  permalink?: string;
  status?: string;
  substatus?: string | null;
  statusDetails?: Record<string, unknown> | null;
  project?: { slug?: string } | null;
  organization?: { slug?: string } | null;
}

const GENERIC_SENTRY_SUBDOMAINS = new Set(["www", "us", "de", "app", "ingest", "sentry"]);
const IGNORE_DETAIL_KEYS = [
  "ignoreCount",
  "ignoreWindow",
  "ignoreUserCount",
  "ignoreUserWindow",
  "ignoreUntil",
] as const;

export class SentryApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function sanitizeBaseUrl(
  raw: string | undefined,
  allowHost: (host: string) => boolean,
): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      !allowHost(u.hostname.toLowerCase())
    ) {
      return undefined;
    }
    return u.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export function sanitizeSentryPermalink(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      !(host === "sentry.io" || host.endsWith(".sentry.io"))
    ) {
      return undefined;
    }
    const clean = u.toString();
    return /[|<>]/.test(clean) ? undefined : clean;
  } catch {
    return undefined;
  }
}

export function extractIssueOrg(issue: SentryIssueData): string | undefined {
  const explicit = typeof issue.organization?.slug === "string" ? issue.organization.slug.trim() : "";
  if (explicit) return explicit.toLowerCase();
  const permalink = typeof issue.permalink === "string" ? issue.permalink.trim() : "";
  if (!permalink) return undefined;
  try {
    const u = new URL(permalink);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || !(host === "sentry.io" || host.endsWith(".sentry.io"))) {
      return undefined;
    }
    const pathMatch = /\/organizations\/([^/?#]+)/.exec(u.pathname);
    if (pathMatch?.[1]) return decodeURIComponent(pathMatch[1]).toLowerCase();
    if (host.endsWith(".sentry.io")) {
      const labels = host.slice(0, -".sentry.io".length).split(".");
      if (labels.length === 1 && labels[0] && !GENERIC_SENTRY_SUBDOMAINS.has(labels[0])) {
        return labels[0];
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function matchesSentryTargetState(issue: SentryIssueData, op: SentryActionOp): boolean {
  const details = (issue.statusDetails && typeof issue.statusDetails === "object"
    ? issue.statusDetails
    : {}) as Record<string, unknown>;
  if (op === "r") {
    return (
      issue.status === "resolved" &&
      details.inNextRelease !== true &&
      (details.inRelease === undefined || details.inRelease === null)
    );
  }
  if (op === "rnr") {
    return (
      issue.status === "resolved" &&
      (details.inNextRelease === true || (typeof details.inRelease === "string" && details.inRelease.trim().length > 0))
    );
  }
  if (op === "ae") {
    return (
      issue.status === "ignored" &&
      issue.substatus === "archived_until_escalating" &&
      IGNORE_DETAIL_KEYS.every((k) => details[k] === undefined || details[k] === null)
    );
  }
  if (op === "af") {
    return (
      issue.status === "ignored" &&
      issue.substatus === "archived_forever" &&
      IGNORE_DETAIL_KEYS.every((k) => details[k] === undefined || details[k] === null)
    );
  }
  return (
    issue.status === "ignored" &&
    issue.substatus === "archived_until_condition_met" &&
    details.ignoreCount === 10 &&
    IGNORE_DETAIL_KEYS.filter((k) => k !== "ignoreCount").every(
      (k) => details[k] === undefined || details[k] === null,
    )
  );
}

export async function sentryIssueRequest(opts: {
  baseUrl: string;
  org: string;
  token: string;
  method: "GET" | "PUT";
  sentryId: string;
  body?: Record<string, unknown>;
  timeoutMs: number;
  allowFallback?: boolean;
  fetchImpl: typeof fetch;
}): Promise<SentryIssueData> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${opts.token}`,
    ...(opts.body ? { "content-type": "application/json; charset=utf-8" } : {}),
  };
  const init: RequestInit = {
    method: opts.method,
    redirect: "error",
    headers,
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    signal: AbortSignal.timeout(opts.timeoutMs),
  };
  const orgUrl = `${opts.baseUrl}/api/0/organizations/${encodeURIComponent(opts.org)}/issues/${encodeURIComponent(opts.sentryId)}/`;
  const resp = await opts.fetchImpl(orgUrl, init);
  if (resp.ok) return (await resp.json()) as SentryIssueData;
  if (resp.status >= 500 && opts.allowFallback !== false) {
    const bareUrl = `${opts.baseUrl}/api/0/issues/${encodeURIComponent(opts.sentryId)}/`;
    const fallbackResp = await opts.fetchImpl(bareUrl, {
      ...init,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (fallbackResp.ok) return (await fallbackResp.json()) as SentryIssueData;
    throw new SentryApiError(fallbackResp.status, `sentry_${opts.method}_http_${fallbackResp.status}`);
  }
  throw new SentryApiError(resp.status, `sentry_${opts.method}_http_${resp.status}`);
}
