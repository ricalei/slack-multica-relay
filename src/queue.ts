import { digest } from "./thread-router.js";
import type { RelayConfig } from "./config.js";

export async function enqueue(
  payload: unknown, dedup: string, flow: string, config: RelayConfig,
  start: number, fetchImpl: typeof fetch, eventKey = dedup,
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
        signal: AbortSignal.timeout(2000),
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
