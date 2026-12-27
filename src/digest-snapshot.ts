import { randomUUID, timingSafeEqual } from "node:crypto";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";

export type DigestGroupKey = "remind" | "pr" | "decision" | "fixing" | "investigating" | "observing";

export const VALID_DIGEST_GROUPS = new Set<DigestGroupKey>([
  "remind",
  "pr",
  "decision",
  "fixing",
  "investigating",
  "observing",
]);

export interface SnapshotPrItem {
  repo: string;
  num: string;
  isDraft: boolean;
  summary: string;
}

export interface DigestSnapshotItem {
  sentryId: string;
  shortId: string;
  group: DigestGroupKey;
  owner: string;
  ident?: string;
  multicaIssueId?: string;
  prSource?: string;
  detail?: string;
  prs: SnapshotPrItem[];
  prDoneText?: string;
  sentryDoneText?: string;
  sentryDoneOp?: string;
}

export interface DigestSnapshot {
  id: string;
  title: string;
  createdAt: string;
  items: DigestSnapshotItem[];
}

export interface DigestSnapshotRuntime {
  syncToken: string;
  store?: ThreadStore;
  fetchImpl: typeof fetch;
}

const SNAPSHOT_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_SNAPSHOT_BYTES = 128 * 1024;
const MAX_SNAPSHOT_ITEMS = 60;
const MAX_PRS_PER_ITEM = 5;
const SNAPSHOT_ID_RE = /^[a-f0-9]{8,32}$/i;
const SENTRY_ID_RE = /^[1-9][0-9]{0,19}$/;
const MULTICA_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
const FIN_IDENT_RE = /^FIN-[1-9][0-9]{0,7}$/;
const REPO_RE = /^(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
const PR_NUM_RE = /^[1-9][0-9]{0,7}$/;

function safeEqualToken(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

export function loadDigestSnapshotRuntime(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  storeOverride?: ThreadStore,
): DigestSnapshotRuntime {
  const kvUrl = (env.KV_REST_API_URL ?? "").trim();
  const kvToken = (env.KV_REST_API_TOKEN ?? "").trim();
  return {
    syncToken: (env.DIGEST_PANEL_SYNC_TOKEN ?? "").trim(),
    store: storeOverride ?? (kvUrl && kvToken ? new UpstashThreadStore(kvUrl, kvToken, fetchImpl) : undefined),
    fetchImpl,
  };
}

export function parseSnapshotInput(raw: unknown): { title: string; items: DigestSnapshotItem[] } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title.trim().slice(0, 80) : "FinTech 快捷处置面板";
  if (!Array.isArray(obj.items) || obj.items.length === 0 || obj.items.length > MAX_SNAPSHOT_ITEMS) return null;

  const items: DigestSnapshotItem[] = [];
  const seenSids = new Set<string>();
  const seenPrKeys = new Set<string>();
  for (const entry of obj.items) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const e = entry as Record<string, unknown>;
    const sentryId = typeof e.s === "string" ? e.s.trim() : typeof e.sentryId === "string" ? e.sentryId.trim() : "";
    const shortId = typeof e.k === "string" ? e.k.trim().slice(0, 80) : typeof e.shortId === "string" ? e.shortId.trim().slice(0, 80) : "";
    const rawGroup = typeof e.g === "string" ? e.g.trim() : typeof e.group === "string" ? e.group.trim() : "";
    if (!SENTRY_ID_RE.test(sentryId) || !shortId || seenSids.has(sentryId) || !VALID_DIGEST_GROUPS.has(rawGroup as DigestGroupKey)) {
      return null;
    }
    seenSids.add(sentryId);
    const rawOwner = typeof e.o === "string" ? e.o.trim() : typeof e.owner === "string" ? e.owner.trim() : "";
    const owner = (rawOwner || "FinTech").slice(0, 48);
    const rawIdent = typeof e.f === "string" ? e.f.trim() : typeof e.ident === "string" ? e.ident.trim() : "";
    const ident = FIN_IDENT_RE.test(rawIdent) ? rawIdent : undefined;
    const rawMid = typeof e.m === "string" ? e.m.trim() : typeof e.multicaIssueId === "string" ? e.multicaIssueId.trim() : "";
    const multicaIssueId = MULTICA_ID_RE.test(rawMid) ? rawMid : undefined;
    const prSource = e.src === "resolver" || e.prSource === "resolver" ? "resolver" : undefined;
    const rawDetail = typeof e.d === "string" ? e.d.trim() : typeof e.detail === "string" ? e.detail.trim() : "";
    const detail = rawDetail ? rawDetail.slice(0, 600) : undefined;

    const prs: SnapshotPrItem[] = [];
    if (e.prs !== undefined) {
      if (!Array.isArray(e.prs) || e.prs.length > MAX_PRS_PER_ITEM) return null;
      for (const row of e.prs) {
        let repo = "";
        let num = "";
        let isDraft = false;
        let summary = "";
        if (Array.isArray(row) && row.length >= 2) {
          repo = typeof row[0] === "string" ? row[0].trim() : "";
          num = typeof row[1] === "string" ? row[1].trim() : "";
          isDraft = Boolean(row[2]);
          summary = typeof row[3] === "string" ? row[3].trim().slice(0, 200) : "";
        } else if (row && typeof row === "object" && !Array.isArray(row)) {
          const r = row as Record<string, unknown>;
          repo = typeof r.repo === "string" ? r.repo.trim() : "";
          num = typeof r.num === "string" ? r.num.trim() : "";
          isDraft = Boolean(r.isDraft);
          summary = typeof r.summary === "string" ? r.summary.trim().slice(0, 200) : "";
        } else {
          return null;
        }
        if (!REPO_RE.test(repo) || !PR_NUM_RE.test(num)) return null;
        const prKey = `${repo}:${num}`;
        if (seenPrKeys.has(prKey)) continue;
        seenPrKeys.add(prKey);
        prs.push({ repo, num, isDraft, summary });
      }
    }
    items.push({
      sentryId,
      shortId,
      group: rawGroup as DigestGroupKey,
      owner,
      ident,
      multicaIssueId,
      prSource,
      detail,
      prs,
    });
  }
  return { title, items };
}

export async function saveDigestSnapshot(store: ThreadStore, snapshot: DigestSnapshot): Promise<void> {
  await store.set(`digest_snapshot:${snapshot.id}`, JSON.stringify(snapshot), SNAPSHOT_TTL_SECONDS);
}

export async function loadDigestSnapshot(store: ThreadStore | undefined, snapshotId: string): Promise<DigestSnapshot | null> {
  if (!store || !SNAPSHOT_ID_RE.test(snapshotId)) return null;
  const raw = await store.get(`digest_snapshot:${snapshotId}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as DigestSnapshot;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function updateSnapshotItemState(
  store: ThreadStore | undefined,
  snapshotId: string,
  updater: (item: DigestSnapshotItem) => boolean,
): Promise<DigestSnapshot | null> {
  if (!store || !SNAPSHOT_ID_RE.test(snapshotId)) return null;
  const lockKey = `digest_snapshot_lock:${snapshotId}`;
  const lockOwner = randomUUID();
  let acquired = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    acquired = await store.setIfAbsent(lockKey, lockOwner, 3).catch(() => false);
    if (acquired) break;
    await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
  }
  try {
    const snap = await loadDigestSnapshot(store, snapshotId);
    if (!snap) return null;
    let changed = false;
    for (const item of snap.items) {
      if (updater(item)) changed = true;
    }
    if (changed) {
      await saveDigestSnapshot(store, snap).catch(() => {});
    }
    return snap;
  } finally {
    if (acquired) {
      await store.releaseIfOwner(lockKey, lockOwner).catch(() => {});
    }
  }
}

export async function acceptDigestSnapshot(
  request: Request,
  runtime: DigestSnapshotRuntime = loadDigestSnapshotRuntime(),
): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  if (!runtime.syncToken || !runtime.store) {
    return Response.json({ error: "snapshot_not_configured" }, { status: 503 });
  }
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!safeEqualToken(token, runtime.syncToken)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_SNAPSHOT_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_SNAPSHOT_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = parseSnapshotInput(parsedJson);
  if (!parsed) {
    return Response.json({ error: "invalid_snapshot_payload" }, { status: 400 });
  }
  const snapshot: DigestSnapshot = {
    id: randomUUID().replaceAll("-", ""),
    title: parsed.title,
    createdAt: new Date().toISOString(),
    items: parsed.items,
  };
  try {
    await saveDigestSnapshot(runtime.store, snapshot);
  } catch (err) {
    console.warn("[digest-snapshot] store_failed", err);
    return Response.json({ error: "store_unavailable" }, { status: 503 });
  }
  return Response.json({ ok: true, snapshot_id: snapshot.id, item_count: snapshot.items.length }, { status: 200 });
}
