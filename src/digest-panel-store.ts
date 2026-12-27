import type { ThreadStore } from "./thread-store.js";

export const PANEL_ACTION_BLOCK_PREFIX = "fp:";

const PANEL_TTL_SECONDS = 24 * 60 * 60;
const PANEL_ID_RE = /^[a-f0-9]{8,32}$/i;
const SLACK_TS_RE = /^\d{1,12}\.\d{1,9}$/;
const RESPONSE_URL_RE = /^https:\/\/hooks\.slack\.com\/actions\/[\w-]+\/[\w-]+\/[\w-]+$/u;

export interface PanelActionContext {
  panelId: string;
  receiptThreadTs?: string;
}

export function makePanelActionBlockId(
  panelId: string,
  receiptThreadTs: string | undefined,
  index: number,
): string {
  const tsPart = receiptThreadTs && SLACK_TS_RE.test(receiptThreadTs) ? receiptThreadTs : "none";
  return `${PANEL_ACTION_BLOCK_PREFIX}${panelId}:${tsPart}:${index}`;
}

export function parsePanelActionBlockId(blockId: string | undefined): PanelActionContext | null {
  if (typeof blockId !== "string" || !blockId.startsWith(PANEL_ACTION_BLOCK_PREFIX)) return null;
  const parts = blockId.slice(PANEL_ACTION_BLOCK_PREFIX.length).split(":");
  if (parts.length !== 3) return null;
  const [panelId, tsPart] = parts;
  if (!panelId || !PANEL_ID_RE.test(panelId)) return null;
  const receiptThreadTs = tsPart && tsPart !== "none" && SLACK_TS_RE.test(tsPart) ? tsPart : undefined;
  return { panelId, receiptThreadTs };
}

export async function saveEphemeralPanelBlocks(
  store: ThreadStore | undefined,
  panelId: string,
  blocks: unknown[],
): Promise<void> {
  if (!store || !PANEL_ID_RE.test(panelId)) return;
  await store.set(`digest_panel:${panelId}`, JSON.stringify(blocks), PANEL_TTL_SECONDS);
}

async function loadEphemeralPanelBlocks(
  store: ThreadStore | undefined,
  panelId: string,
): Promise<unknown[] | undefined> {
  if (!store || !PANEL_ID_RE.test(panelId)) return undefined;
  const raw = await store.get(`digest_panel:${panelId}`);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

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

export async function applyEphemeralPanelUpdate(opts: {
  store: ThreadStore | undefined;
  fetchImpl: typeof fetch;
  responseUrl: string | undefined;
  blockId: string | undefined;
  messageBlocks: unknown[] | undefined;
  transform: (blocks: unknown[] | undefined) => unknown[] | undefined;
  fallbackText: string;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 2_000;
  const ctx = parsePanelActionBlockId(opts.blockId);
  const currentBlocks =
    Array.isArray(opts.messageBlocks) && opts.messageBlocks.length > 0
      ? opts.messageBlocks
      : ctx
        ? await loadEphemeralPanelBlocks(opts.store, ctx.panelId).catch(() => undefined)
        : undefined;
  const updated = opts.transform(currentBlocks);
  if (updated) {
    if (ctx) {
      await saveEphemeralPanelBlocks(opts.store, ctx.panelId, updated).catch(() => {});
    }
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
