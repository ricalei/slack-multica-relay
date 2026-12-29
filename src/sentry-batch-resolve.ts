import { randomUUID } from "node:crypto";
import { digest, enqueue, type QueueTarget } from "./queue.js";
import {
  escapeSlackMrkdwn, loadSentryActionRuntime, slackApi, syncMulticaClosed, type SentryActionRuntime,
} from "./sentry-action.js";
import {
  extractIssueOrg, sanitizeBaseUrl, sanitizeSentryPermalink, SentryApiError, sentryIssueRequest,
} from "./sentry-api.js";
import { verifySlackSignature } from "./signature.js";
import type { ThreadStore } from "./thread-store.js";

const ACTION_ID = /^fintech_sentry_batch_resolve(?::[a-z0-9_-]{1,32})?$/u;
const ISSUE_ID = /^[1-9][0-9]{0,19}$/u;
const MULTICA_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const USER_ID = /^[UW][A-Z0-9]+$/u;
const CHANNEL_ID = /^[CG][A-Z0-9]+$/u;
const SLACK_TS = /^[0-9]{1,16}\.[0-9]{6}$/u;
const RESPONSE_URL = /^https:\/\/hooks\.slack\.com\/actions\/[\w-]+\/[\w-]+\/[\w-]+$/u;
const BATCH_LOCK_TTL = 45;
const MAX_BODY_BYTES = 256 * 1024;
type BatchEntry = [sentryId: string, multicaIssueId: string, owners: string[]];
type BatchContext = {
  // threadTs is the audit destination in the queue payload.
  teamId: string; channelId: string; sourceMessageTs: string; threadTs: string; noticeThreadTs?: string;
  clickerId: string; responseUrl?: string;
};
export type SentryBatchTask = BatchContext & {
  taskType: "sentry_batch_resolve"; id: string; org: string; entries: BatchEntry[]; lockOwner: string;
};
type ReadyRuntime = SentryActionRuntime & { store: ThreadStore };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matches(value: unknown, regex: RegExp): value is string {
  // JavaScript's $ also matches before a final newline.
  return typeof value === "string" && regex.exec(value)?.[0] === value;
}

export function parseSentryBatchValue(value: unknown): BatchEntry[] | null {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 1_900) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return null;
  }
  if (!record(raw) || raw.v !== 1 || !Array.isArray(raw.i) || raw.i.length === 0) return null;
  const entries: BatchEntry[] = [];
  for (const item of raw.i) {
    if (!Array.isArray(item) || item.length !== 3) return null;
    const [sid, mid, owners] = item;
    if (!matches(sid, ISSUE_ID) || (mid !== "" && !matches(mid, MULTICA_ID)) ||
        !Array.isArray(owners) || !owners.every((owner) => matches(owner, USER_ID))) return null;
    entries.push([sid, mid, [...new Set<string>(owners)]]);
  }
  return entries;
}

export function ownedSentryBatchEntries(entries: BatchEntry[], clickerId: string): BatchEntry[] {
  const owned = new Map<string, BatchEntry>();
  for (const entry of entries) {
    if (entry[2].includes(clickerId) && !owned.has(entry[0])) owned.set(entry[0], entry);
  }
  return [...owned.values()];
}

function admitted(runtime: SentryActionRuntime, clicker: unknown, channel: unknown): boolean {
  return matches(clicker, USER_ID) && runtime.allowedSenderIds.has(clicker) && !runtime.blockedSenderIds.has(clicker) &&
    matches(channel, CHANNEL_ID) && runtime.allowedChannelIds?.has(channel) === true;
}

function ready(runtime: SentryActionRuntime): runtime is ReadyRuntime {
  return Boolean(runtime.store && runtime.botToken && runtime.teamId && runtime.sentryToken &&
    runtime.sentryBaseUrl && runtime.sentryOrg && runtime.allowedProjects.size);
}

function loadQueueTarget(env: NodeJS.ProcessEnv): QueueTarget | undefined {
  const queueUrl = sanitizeBaseUrl(env.QSTASH_URL?.trim() || "https://qstash.upstash.io", () => true);
  const consumerUrl = sanitizeBaseUrl(env.RELAY_CONSUMER_URL, () => true);
  const queueToken = env.QSTASH_TOKEN?.trim();
  if (queueUrl && consumerUrl && queueToken) return { queueUrl, consumerUrl, queueToken };
}

function enqueueSentryBatchResolve(
  task: SentryBatchTask, config: QueueTarget, fetchImpl: typeof fetch,
): Promise<Response> {
  const scope = ['sentry_batch_resolve', task.teamId, task.channelId, task.sourceMessageTs, task.clickerId].join(":");
  return enqueue(task, task.id, scope, config, Date.now(), fetchImpl, task.id, AbortSignal.timeout(950));
}

function batchLock(org: string, context: BatchContext): string {
  return `sentry_batch_lock:${org}:${context.sourceMessageTs}:${context.clickerId}`;
}

function ack(): Response {
  return new Response("", { status: 200 });
}

async function notify(
  runtime: SentryActionRuntime, context: BatchContext, text: string, timeoutMs: number, deadline?: number,
): Promise<void> {
  try {
    await slackApi(runtime, "chat.postEphemeral", {
      channel: context.channelId, user: context.clickerId, thread_ts: context.noticeThreadTs, text,
    }, timeoutMs);
    return;
  } catch {
    console.warn("[sentry-batch] post_ephemeral_failed");
  }
  const remaining = deadline === undefined ? timeoutMs : Math.min(timeoutMs, deadline - Date.now());
  if (!matches(context.responseUrl, RESPONSE_URL) || remaining <= 0) return;
  try {
    const response = await runtime.fetchImpl(context.responseUrl, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
      signal: AbortSignal.timeout(remaining),
    });
    if (!response.ok) throw new Error("ephemeral_failed");
  } catch {
    console.warn("[sentry-batch] response_url_failed");
  }
}

export async function routeSentryBatchInteractivity(
  request: Request, fallback: (req: Request) => Promise<Response>,
  runtime = loadSentryActionRuntime(), queue = loadQueueTarget(process.env),
): Promise<Response> {
  if (request.method !== "POST") return fallback(request);
  const deadline = Date.now() + 2_500;
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return new Response(null, { status: 413 });
  const raw = await request.clone().text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return new Response(null, { status: 413 });
  let payload;
  try {
    payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "null");
  } catch {
    return fallback(request);
  }
  const action = payload?.type === "block_actions" ? payload.actions?.[0] : undefined;
  if (action?.type !== "button" || !matches(action.action_id, ACTION_ID)) return fallback(request);

  if (!runtime.signingSecrets.length || !runtime.teamId) return new Response(null, { status: 503 });
  const ts = request.headers.get("x-slack-request-timestamp") ?? undefined;
  const signature = request.headers.get("x-slack-signature") ?? undefined;
  if (!runtime.signingSecrets.some((secret) => verifySlackSignature(raw, ts, signature, secret)))
    return new Response(null, { status: 401 });
  const clickerId = payload.user?.id;
  const channelId = payload.channel?.id;
  if (payload.team?.id !== runtime.teamId || !admitted(runtime, clickerId, channelId))
    return new Response(null, { status: 403 });

  const sourceMessageTs = payload.message?.ts ?? payload.container?.message_ts;
  const messageThreadTs = payload.message?.thread_ts;
  const auditThreadTs = messageThreadTs ?? payload.container?.thread_ts ?? sourceMessageTs;
  if (payload.container?.is_ephemeral || !matches(sourceMessageTs, SLACK_TS) || !matches(auditThreadTs, SLACK_TS))
    return new Response(null, { status: 400 });
  const noticeThreadTs = messageThreadTs && messageThreadTs !== sourceMessageTs ? auditThreadTs : undefined;
  const context: BatchContext = {
    teamId: runtime.teamId, channelId, clickerId, sourceMessageTs, threadTs: auditThreadTs, noticeThreadTs,
    responseUrl: matches(payload.response_url, RESPONSE_URL) ? payload.response_url : undefined,
  };
  const notice = (text: string) => notify(runtime, context, text, Math.min(1_000, Math.max(400, deadline - Date.now())), deadline);
  const reply = async (text: string) => { await notice(text); return ack(); };
  const all = parseSentryBatchValue(action.value);
  if (!all) return reply("批量处置数据校验失败，请联系值守管理员。");
  const entries = ownedSentryBatchEntries(all, clickerId);
  if (!entries.length) return reply(`当前待扭转列表中没有归属你的条目（共 ${new Set(all.map(([sid]) => sid)).size} 条，归属其他负责人），未执行任何变更。`);
  if (!ready(runtime) || !queue) return reply("批量处置配置未就绪，请联系值守管理员。");

  const lockKey = batchLock(runtime.sentryOrg, context);
  const lockOwner = randomUUID();
  try {
    if (!await runtime.store.setIfAbsent(lockKey, lockOwner, BATCH_LOCK_TTL, 500))
      return reply("正在处理你名下的待扭转 Sentry，请稍候片刻。");
  } catch {
    return reply("状态存储暂时不可用，请稍后重试。");
  }
  const id = digest([context.teamId, channelId, sourceMessageTs, clickerId, action.action_id,
    matches(action.action_ts, SLACK_TS) ? action.action_ts : signature].join(":"));
  const task: SentryBatchTask = { ...context, taskType: "sentry_batch_resolve", id, org: runtime.sentryOrg, entries, lockOwner };
  const queued = await enqueueSentryBatchResolve(task, queue, runtime.fetchImpl);
  if (!queued.ok) {
    await Promise.allSettled([
      runtime.store.releaseIfOwner(lockKey, lockOwner, 500), notice("批量处置受理失败，请稍后重试。"),
    ]);
    return ack();
  }
  return reply(`⏳ 已受理，正在核查并批量 Resolve 你名下的 ${entries.length} 条待扭转 Sentry（已 Resolved/Archived 的条目会自动跳过）…`);
}

type ItemResult = { status: "resolved" | "skipped" | "failed"; ref: string; note?: string };

function failureReason(err: unknown): string {
  if (err instanceof SentryApiError) {
    if (err.status === 403) return "403 无权限";
    if (err.status === 404) return "404 未找到";
    return `Sentry HTTP ${err.status}`;
  }
  return err instanceof Error && ["TimeoutError", "AbortError"].includes(err.name) ? "请求超时" : "Sentry 请求失败";
}

function terminalStatus(status: string | undefined, substatus: string | null | undefined): string | undefined {
  if (status === "resolved" || status === "archived" || status === "ignored") return status;
  if (status?.startsWith("resolved ") || status?.startsWith("resolved_") || substatus?.startsWith("resolved_")) return "resolved";
  if (substatus?.startsWith("archived_")) return "archived";
  return undefined;
}

async function resolveItem(
  runtime: ReadyRuntime, clickerId: string, entry: BatchEntry, deadline: number,
): Promise<ItemResult> {
  const [sentryId, multicaIssueId] = entry;
  const fallback = `Sentry #${sentryId}`;
  let ref = fallback;
  const lock = `sentry_action_lock:${runtime.sentryOrg}:${sentryId}`;
  const owner = `${clickerId}:${randomUUID()}`;
  if (Date.now() >= deadline) return { status: "failed", ref, note: "批处理超时" };
  let acquired: boolean;
  try {
    acquired = await runtime.store.setIfAbsent(lock, owner, 30);
  } catch {
    return { status: "failed", ref, note: "互斥锁暂不可用" };
  }
  if (!acquired) return { status: "skipped", ref, note: "并发处理中，已跳过" };
  const timeoutMs = () => Math.min(4_000, Math.max(1_000, deadline - Date.now()));
  const request = (method: "GET" | "PUT") => sentryIssueRequest({
    baseUrl: runtime.sentryBaseUrl, org: runtime.sentryOrg, token: runtime.sentryToken,
    sentryId, method, timeoutMs: timeoutMs(), fetchImpl: runtime.fetchImpl,
    ...(method === "PUT" ? { body: { status: "resolved" }, allowFallback: false } : {}),
  });
  try {
    const before = await request("GET");
    const project = String(before.project?.slug ?? "").toLowerCase();
    if (String(before.id ?? "") !== sentryId || extractIssueOrg(before) !== runtime.sentryOrg.toLowerCase() ||
        !runtime.allowedProjects.has(project)) return { status: "failed", ref, note: "非白名单项目或 Issue 范围不匹配" };
    const shortId = escapeSlackMrkdwn(String(before.shortId || fallback).replace(/[\r\n|]/g, " ").slice(0, 80));
    const permalink = sanitizeSentryPermalink(before.permalink);
    ref = permalink ? `<${permalink}|${shortId}>` : shortId;
    const terminal = terminalStatus(before.status, before.substatus);
    if (terminal) return { status: "skipped", ref, note: `已 ${terminal}` };
    if (before.status !== "unresolved") return { status: "failed", ref, note: "无法确认当前状态" };
    if (Date.now() >= deadline) return { status: "failed", ref, note: "批处理超时" };

    const updated = await request("PUT");
    if (updated.status !== "resolved" && (await request("GET")).status !== "resolved")
      return { status: "failed", ref, note: "写后状态未确认，请检查 Sentry" };
    if (!multicaIssueId) return { status: "resolved", ref };
    try {
      const sync = await syncMulticaClosed(runtime, { multicaIssueId, clickerId, op: "r", timeoutMs: timeoutMs(), reportFailure: true });
      const notes = { synced: "Multica 已同步", already_closed: "Multica 已关闭",
        already_claimed: "Multica 同步已受理", unconfigured: "Multica 未配置，未同步" };
      return { status: "resolved", ref, note: notes[sync] };
    } catch {
      return { status: "resolved", ref, note: "Multica 同步失败" };
    }
  } catch (err) {
    return { status: "failed", ref, note: failureReason(err) };
  } finally {
    await runtime.store.releaseIfOwner(lock, owner).catch(() => {});
  }
}

export async function handleSentryBatchResolve(
  data: Record<string, unknown>, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch,
  runtime = loadSentryActionRuntime(env, fetchImpl),
): Promise<Response> {
  const { teamId, org, channelId, sourceMessageTs, threadTs: auditThreadTs, noticeThreadTs, clickerId, id, lockOwner, responseUrl } = data;
  const entries = parseSentryBatchValue(JSON.stringify({ v: 1, i: data.entries }));
  if (!entries || !matches(id, /^[0-9a-f]{64}$/u) || !matches(lockOwner, MULTICA_ID) ||
      !matches(sourceMessageTs, SLACK_TS) || !matches(auditThreadTs, SLACK_TS) || !matches(clickerId, USER_ID) ||
      (noticeThreadTs !== undefined && (noticeThreadTs !== auditThreadTs || noticeThreadTs === sourceMessageTs)) ||
      !matches(channelId, CHANNEL_ID) || typeof teamId !== "string" || typeof org !== "string")
    return Response.json({ action: "rejected", reason: "invalid_batch" });
  if (!ready(runtime)) return Response.json({ error: "sentry_batch_unavailable" }, { status: 503 });
  if (teamId !== runtime.teamId || org !== runtime.sentryOrg || !admitted(runtime, clickerId, channelId))
    return Response.json({ action: "rejected", reason: "policy_changed" });
  const owned = ownedSentryBatchEntries(entries, clickerId);
  if (owned.length !== entries.length)
    return Response.json({ action: "rejected", reason: "invalid_batch_ownership" });

  const context: BatchContext = {
    teamId, channelId, clickerId, sourceMessageTs, threadTs: auditThreadTs,
    noticeThreadTs: typeof noticeThreadTs === "string" ? noticeThreadTs : undefined,
    responseUrl: matches(responseUrl, RESPONSE_URL) ? responseUrl : undefined,
  };
  const deliveryKey = `sentry_batch_delivery:${id}`;
  try {
    if (!await runtime.store.setIfAbsent(deliveryKey, lockOwner, 24 * 60 * 60))
      return Response.json({ action: "duplicate" });
  } catch {
    return Response.json({ error: "sentry_batch_store_unavailable" }, { status: 503 });
  }

  try {
    const deadline = Date.now() + 30_000;
    const results: ItemResult[] = new Array(owned.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, owned.length) }, async () => {
      while (next < owned.length) {
        const index = next++;
        results[index] = await resolveItem(runtime, clickerId, owned[index]!, deadline);
      }
    }));
    const resolved = results.filter((entry) => entry.status === "resolved");
    const skipped = results.filter((entry) => entry.status === "skipped");
    const failed = results.filter((entry) => entry.status === "failed");
    const section = (title: string, items: ItemResult[]) =>
      [`${title}（${items.length}）`, ...items.map(({ ref, note }) => `• ${ref}${note ? `（${note}）` : ""}`)].join("\n");
    const summary = [section("✅ 新 Resolve", resolved), section("⏭️ 已跳过", skipped), section("❌ 失败", failed)].join("\n\n");
    await Promise.all([
      notify(runtime, context, summary, 3_000),
      ...(resolved.length ? [slackApi(runtime, "chat.postMessage", {
        channel: channelId, thread_ts: auditThreadTs, unfurl_links: false, unfurl_media: false,
        text: `✅ <@${clickerId}> 一键 Resolve 了 ${resolved.length} 条待扭转 Sentry：${resolved.map((item) => item.ref).join("、")}${skipped.length ? `（另跳过 ${skipped.length} 条已处理）` : ""}`,
      }, 3_000).catch(() => console.warn("[sentry-batch] audit_failed"))] : []),
    ]);
    return Response.json({ action: "completed", resolved: resolved.length, skipped: skipped.length, failed: failed.length });
  } catch {
    await runtime.store.releaseIfOwner(deliveryKey, lockOwner).catch(() => {});
    return Response.json({ error: "sentry_batch_unexpected" }, { status: 503 });
  } finally {
    await runtime.store.releaseIfOwner(batchLock(org, context), lockOwner).catch(() => {});
  }
}
