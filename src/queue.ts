import { createHash } from "node:crypto";
import type { SentryBatchTask } from "./sentry-batch-resolve.js";
import type { RelayConfig } from "./config.js";
import type { DmFollowupBinding, DmFollowupRuntime } from "./dm-followup.js";

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export type QueueTarget = Pick<RelayConfig, "queueUrl" | "queueToken" | "consumerUrl">;

export async function enqueue(
  payload: unknown, dedup: string, flow: string, config: QueueTarget,
  start: number, fetchImpl: typeof fetch, eventKey = dedup, signal?: AbortSignal,
): Promise<Response> {
  try {
    const response = await fetchImpl(
      config.queueUrl + "/v2/publish/" + config.consumerUrl,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.queueToken}`,
          "content-type": "application/json",
          "Upstash-Deduplication-Id": digest(
            config.consumerUrl + ":" + dedup,
          ),
          "Upstash-Retries": "3",
          "Upstash-Timeout": "50s",
          "Upstash-Flow-Control-Key": digest(
            config.consumerUrl + ":" + flow,
          ),
          "Upstash-Flow-Control-Value": "parallelism=1",
        },
        body: JSON.stringify(payload),
        signal: signal ?? AbortSignal.timeout(2000),
      },
    );
    if (!response.ok) throw new Error("queue_publish_failed");
    const queued: unknown = await response.json();
    if (!queued || typeof queued !== "object" || !("messageId" in queued) || typeof queued.messageId !== "string")
      throw new Error("invalid_queue_response");
    console.info("relay_admission", {
      eventId: digest(eventKey),
      queueMessageId: queued.messageId,
      durationMs: Date.now() - start,
    });
    return Response.json({ action: "accepted", queueMessageId: queued.messageId });
  } catch (error) {
    console.warn("relay_admission", {
      eventId: digest(eventKey),
      reason: error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name) ? "timeout" : "upstream_failed",
      durationMs: Date.now() - start,
    });
    return Response.json({ error: "queue_unavailable", retryable: true }, { status: 503 });
  }
}

export async function enqueueDmCardEnrich(runtime: DmFollowupRuntime, binding: DmFollowupBinding, deadline: number) {
  const start = Date.now(), budget = Math.min(450, deadline - start);
  if (!runtime.queue || budget < 300) return;
  const { teamId, dmChannelId, dmMessageTs, clickerId, multicaIssueId } = binding;
  const thread = `${teamId}:${dmChannelId}:${dmMessageTs}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budget);
  try {
    await Promise.race([
      enqueue({ taskType: "dm_card_enrich", teamId, dmChannelId, dmMessageTs, clickerId, multicaIssueId },
        `dm_card_enrich:${thread}`, `progress:${thread}`, runtime.queue, start, runtime.fetchImpl, undefined, controller.signal),
      new Promise<void>(resolve => controller.signal.addEventListener("abort", () => {
        console.warn("[dm-followup] enqueue_timeout");
        resolve();
      }, { once: true })),
    ]);
  } catch {
    console.warn("[dm-followup] enqueue_failed");
  } finally {
    clearTimeout(timer);
  }
}

export function enqueueSentryBatchResolve(
  task: SentryBatchTask, config: QueueTarget, fetchImpl: typeof fetch,
): Promise<Response> {
  const scope = ['sentry_batch_resolve', task.teamId, task.channelId, task.sourceMessageTs, task.clickerId].join(":");
  return enqueue(task, task.id, scope, config, Date.now(), fetchImpl, task.id, AbortSignal.timeout(950));
}
