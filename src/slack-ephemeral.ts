export const RESPONSE_URL_RE = /^https:\/\/hooks\.slack\.com\/actions\/[\w-]+\/[\w-]+\/[\w-]+$/u;

async function postResponseUrl(
  fetchImpl: typeof fetch,
  responseUrl: string | undefined,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<void> {
  if (typeof responseUrl !== "string" || !RESPONSE_URL_RE.test(responseUrl.trim())) return;
  const resp = await fetchImpl(responseUrl.trim(), {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`slack_ephemeral_update_http_${resp.status}`);
}

export async function updateEphemeralActionMessage(opts: {
  fetchImpl: typeof fetch;
  responseUrl: string | undefined;
  messageBlocks: unknown[] | undefined;
  transform: (blocks: unknown[] | undefined) => unknown[] | undefined;
  fallbackText: string;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 2_000;
  const blocks = Array.isArray(opts.messageBlocks) && opts.messageBlocks.length ? opts.messageBlocks : undefined;
  const updated = opts.transform(blocks);
  if (updated) {
    await postResponseUrl(
      opts.fetchImpl,
      opts.responseUrl,
      { response_type: "ephemeral", replace_original: true, text: opts.fallbackText, blocks: updated },
      timeoutMs,
    );
    return;
  }
  await postResponseUrl(
    opts.fetchImpl,
    opts.responseUrl,
    { response_type: "ephemeral", replace_original: false, text: opts.fallbackText },
    timeoutMs,
  );
}
