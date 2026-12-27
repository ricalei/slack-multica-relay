import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildEphemeralPanelBlocks,
  DIGEST_PANEL_ACTION_PREFIX,
  DIGEST_PANEL_CLOSE_ACTION_ID,
  parseDigestPanelValue,
  parsePanelActionBlockId,
  routeDigestPanelInteractivity,
  type DigestPanelRuntime,
} from "../src/digest-panel.js";
import { acceptSlackInteractivity, type ReviewForwardRuntime } from "../src/review-forward.js";
import { routeSentryActionInteractivity, type SentryActionRuntime } from "../src/sentry-action.js";
import { MemoryThreadStore } from "../src/thread-store.js";

function signBody(body: string, secret: string, ts = Math.floor(Date.now() / 1000)): Headers {
  const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  return new Headers({
    "content-type": "application/x-www-form-urlencoded",
    "x-slack-request-timestamp": String(ts),
    "x-slack-signature": sig,
  });
}

function makeRequest(payload: unknown, secret: string): Request {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  return new Request("https://relay.invalid/api/slack/interactivity", {
    method: "POST",
    headers: signBody(body, secret),
    body,
  });
}

function samplePanelValue(): string {
  return JSON.stringify({
    g: "🔀 转发 / 处置 PR (2)",
    items: [
      {
        s: "7766644750",
        k: "BUSINESS-MOBILE-7D7",
        f: "FIN-286",
        m: "01a2774f-63db-7360-bfdb-7421b4f6fa69",
        o: "rica",
        src: "resolver",
        prs: [
          ["moego-mobile", "3121", 0, "升级 Stripe Terminal"],
          ["moego-finance-kit", "434", 1, "底座适配"],
        ],
      },
      {
        s: "7337226141",
        k: "BUSINESS-MOBILE-5ES",
        f: "FIN-361",
        m: "01a2819a-4d58-7050-92c0-086c9da76b60",
        o: "Perqin / yueyue",
        // Shared PR with item 0 must be deduplicated across panel items
        prs: [["moego-mobile", "3121", 0, "dup"]],
      },
    ],
  });
}

function makePanelRuntime(
  fetchImpl: typeof fetch,
  overrides: Partial<DigestPanelRuntime> = {},
): DigestPanelRuntime {
  return {
    signingSecrets: ["intern-secret"],
    botToken: "xoxb-intern",
    sentryOrg: "moego-ey",
    multicaWebBase: "https://multica.devops.moego.dev/finance",
    teamId: "T011CF3CMJN",
    allowedSenderIds: new Set(["U05GLCUAUTU", "U051BV5QYDB"]),
    blockedSenderIds: new Set(),
    store: new MemoryThreadStore(),
    fetchImpl,
    ...overrides,
  };
}

describe("digest-panel interactivity & real Slack ephemeral flows (no payload.message)", () => {
  it("opens panel via chat.postEphemeral, persists blocks to KV, deduplicates shared PRs, and handles top-level digests without ephemeral thread_ts", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const store = new MemoryThreadStore();

    // 1. Threaded digest -> passes thread_ts to chat.postEphemeral AND encodes receiptThreadTs in action block_id
    const threadedPayload = {
      type: "block_actions",
      team: { id: "T011CF3CMJN" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CLX3BH0Q7" },
      response_url: "https://hooks.slack.com/actions/T1/B1/abc",
      message: { ts: "1797557681.447799", thread_ts: "1797557365.647639" },
      actions: [{ action_id: `${DIGEST_PANEL_ACTION_PREFIX}:pr:1`, value: samplePanelValue() }],
    };
    const res1 = await routeDigestPanelInteractivity(
      makeRequest(threadedPayload, "intern-secret"),
      async () => new Response("fallback"),
      makePanelRuntime(
        async (url, init) => {
          calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
          return Response.json({ ok: true });
        },
        { store },
      ),
    );
    expect(res1.status).toBe(200);
    const eph1 = calls.find((c) => c.url.endsWith("chat.postEphemeral"))!;
    expect(eph1.body.user).toBe("U05GLCUAUTU");
    expect(eph1.body.thread_ts).toBe("1797557365.647639");
    const blocks1 = eph1.body.blocks as Array<Record<string, unknown>>;
    const sections = blocks1.filter((b) => b.type === "section");
    expect(String((sections[0]!.text as { text: string }).text)).toContain("负责人：*rica*");
    expect(String((sections[1]!.text as { text: string }).text)).toContain("负责人：*Perqin / yueyue*");
    const actionRows = blocks1.filter((b) => b.type === "actions");
    expect(actionRows).toHaveLength(3);
    // Shared PR #3121 deduplicated: row 0 has batch button + select; row 1 has select only
    expect((actionRows[0]!.elements as unknown[]).length).toBe(2);
    expect((actionRows[1]!.elements as unknown[]).length).toBe(1);
    const parsedCtx = parsePanelActionBlockId(String(actionRows[0]!.block_id ?? ""));
    expect(parsedCtx?.receiptThreadTs).toBe("1797557365.647639");
    expect(await store.get(`digest_panel:${parsedCtx!.panelId}`)).not.toBeNull();

    // 2. Top-level (0-reply) digest -> omits thread_ts on chat.postEphemeral, still encodes message.ts as receiptThreadTs
    calls.length = 0;
    const topLevelPayload = {
      ...threadedPayload,
      message: { ts: "1797559999.111111" },
    };
    const res2 = await routeDigestPanelInteractivity(
      makeRequest(topLevelPayload, "intern-secret"),
      async () => new Response("fallback"),
      makePanelRuntime(
        async (url, init) => {
          calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
          return Response.json({ ok: true });
        },
        { store },
      ),
    );
    expect(res2.status).toBe(200);
    const eph2 = calls.find((c) => c.url.endsWith("chat.postEphemeral"))!;
    expect(eph2.body.thread_ts).toBeUndefined();
    const row2 = (eph2.body.blocks as Array<Record<string, unknown>>).find((b) => b.type === "actions")!;
    expect(parsePanelActionBlockId(String(row2.block_id ?? ""))?.receiptThreadTs).toBe("1797559999.111111");
  });

  it("handles real Slack ephemeral clicks (payload.message OMITTED) sequentially, preserving prior done states in KV", async () => {
    const store = new MemoryThreadStore();
    let openedBlocks: Array<Record<string, unknown>> = [];
    const openPayload = {
      type: "block_actions",
      team: { id: "T011CF3CMJN" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CLX3BH0Q7" },
      response_url: "https://hooks.slack.com/actions/T1/B1/open",
      message: { ts: "1797557681.447799", thread_ts: "1797557365.647639" },
      actions: [{ action_id: `${DIGEST_PANEL_ACTION_PREFIX}:pr:1`, value: samplePanelValue() }],
    };
    await routeDigestPanelInteractivity(
      makeRequest(openPayload, "intern-secret"),
      async () => new Response("fallback"),
      makePanelRuntime(
        async (_url, init) => {
          openedBlocks = (JSON.parse(String(init?.body ?? "{}")) as { blocks: Array<Record<string, unknown>> }).blocks;
          return Response.json({ ok: true });
        },
        { store },
      ),
    );
    const firstActionBlock = openedBlocks.find((b) => b.type === "actions")!;
    const blockId = String(firstActionBlock.block_id);
    const [prBtn, sentrySel] = firstActionBlock.elements as Array<Record<string, unknown>>;

    // Step A: Click batch PR button inside ephemeral panel — NO `payload.message` field at all (real Slack behavior)!
    const prCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const prClickPayload = {
      type: "block_actions",
      team: { id: "T011CF3CMJN" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CLX3BH0Q7" },
      response_url: "https://hooks.slack.com/actions/T1/B1/eph-pr",
      container: { is_ephemeral: true, message_ts: "1797560001.1" },
      actions: [{ action_id: prBtn!.action_id, block_id: blockId, value: prBtn!.value }],
    };
    const rfRuntime: ReviewForwardRuntime = {
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      teamId: "T011CF3CMJN",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store,
      fetchImpl: async (url, init) => {
        prCalls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return Response.json({ ok: true, ts: "1797560002.2" });
      },
    };
    expect((await acceptSlackInteractivity(makeRequest(prClickPayload, "intern-secret"), rfRuntime)).status).toBe(200);
    // Receipt lands on parent thread (from block_id), never ephemeral message_ts
    const prReceipt = prCalls.find((c) => c.url.endsWith("chat.postMessage") && c.body.channel === "C0CLX3BH0Q7");
    expect(prReceipt?.body.thread_ts).toBe("1797557365.647639");
    expect(prCalls.some((c) => c.url.endsWith("chat.update"))).toBe(false);
    const ephPrUpd = prCalls.find((c) => c.url === "https://hooks.slack.com/actions/T1/B1/eph-pr")!;
    expect(ephPrUpd.body.replace_original).toBe(true);
    const ephPrElems = ((ephPrUpd.body.blocks as Array<{ type: string; elements?: Array<Record<string, unknown>> }>).find((b) => b.type === "actions")!.elements)!;
    expect((ephPrElems[0]!.text as { text: string }).text).toBe("✅ 已转发 2 个 PR");

    // Step B: Select Sentry `rnr` on the SAME item — still NO `payload.message` — KV must preserve `✅ 已转发 2 个 PR` AND flip dropdown to `🚀 下版已解决`!
    const sentryCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    let getCount = 0;
    const sentryOpts = sentrySel!.options as Array<{ value: string }>;
    const sentryClickPayload = {
      type: "block_actions",
      team: { id: "T011CF3CMJN" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CLX3BH0Q7" },
      response_url: "https://hooks.slack.com/actions/T1/B1/eph-sentry",
      container: { is_ephemeral: true, message_ts: "1797560001.1" },
      actions: [{ type: "static_select", action_id: sentrySel!.action_id, block_id: blockId, selected_option: { value: sentryOpts[1]!.value } }],
    };
    const sentryRuntime: SentryActionRuntime = {
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      sentryBaseUrl: "https://sentry.io",
      sentryToken: "sntrys-test",
      sentryOrg: "moego-ey",
      allowedProjects: new Set(["business-mobile"]),
      teamId: "T011CF3CMJN",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      blockedSenderIds: new Set(),
      store,
      fetchImpl: async (url, init) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        sentryCalls.push({ url: u, method, body });
        if (u.includes("sentry.io")) {
          if (method === "GET") {
            getCount += 1;
            return Response.json({
              id: "7766644750",
              shortId: "BUSINESS-MOBILE-7D7",
              permalink: "https://moego-ey.sentry.io/issues/7766644750/",
              project: { slug: "business-mobile" },
              ...(getCount === 1
                ? { status: "unresolved", statusDetails: {} }
                : { status: "resolved", statusDetails: { inNextRelease: true } }),
            });
          }
          return Response.json({ id: "7766644750", status: "resolved", statusDetails: { inNextRelease: true } });
        }
        return Response.json({ ok: true });
      },
    };
    expect((await routeSentryActionInteractivity(makeRequest(sentryClickPayload, "intern-secret"), async () => new Response("f"), sentryRuntime)).status).toBe(200);
    const sReceipt = sentryCalls.find((c) => c.url.endsWith("chat.postMessage"));
    expect(sReceipt?.body?.thread_ts).toBe("1797557365.647639");
    expect(sentryCalls.some((c) => c.url.endsWith("chat.update"))).toBe(false);
    const ephSentryUpd = sentryCalls.find((c) => c.url === "https://hooks.slack.com/actions/T1/B1/eph-sentry")!;
    expect(ephSentryUpd.body?.replace_original).toBe(true);
    const finalElems = ((ephSentryUpd.body?.blocks as Array<{ type: string; elements?: Array<Record<string, unknown>> }>).find((b) => b.type === "actions")!.elements)!;
    expect((finalElems[0]!.text as { text: string }).text).toBe("✅ 已转发 2 个 PR");
    expect((finalElems[1]!.text as { text: string }).text).toBe("🚀 下版已解决");
  });

  it("enforces close ephemeral guard, PR button value <= 1900 cap, and fail-closed auth/validation", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    // Non-ephemeral close click MUST NOT send delete_original
    const nonEphClose = {
      type: "block_actions",
      team: { id: "T011CF3CMJN" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CLX3BH0Q7" },
      response_url: "https://hooks.slack.com/actions/T1/B1/close",
      container: { is_ephemeral: false },
      actions: [{ action_id: DIGEST_PANEL_CLOSE_ACTION_ID, value: "close" }],
    };
    await routeDigestPanelInteractivity(
      makeRequest(nonEphClose, "intern-secret"),
      async () => new Response("fallback"),
      makePanelRuntime(async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return Response.json({ ok: true });
      }),
    );
    expect(calls).toHaveLength(0);

    // Ephemeral close click sends delete_original: true
    await routeDigestPanelInteractivity(
      makeRequest({ ...nonEphClose, container: { is_ephemeral: true } }, "intern-secret"),
      async () => new Response("fallback"),
      makePanelRuntime(async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return Response.json({ ok: true });
      }),
    );
    expect(calls[0]?.body).toEqual({ delete_original: true });

    // Oversized PR summaries in batch are progressively trimmed to stay <= 1900 chars
    const longPanel = parseDigestPanelValue(
      JSON.stringify({
        g: "PR",
        items: [
          {
            s: "123",
            k: "ONLINE-BOOKING-CLIENT-WEB-999",
            f: "FIN-999",
            m: "01a2774f-63db-7360-bfdb-7421b4f6fa69",
            o: "rica",
            prs: Array.from({ length: 5 }, (_, i) => [
              "moego-online-booking-client-web-very-long-repo-name",
              String(1000 + i),
              0,
              "摘要内容".repeat(50),
            ]),
          },
        ],
      }),
    )!;
    const built = buildEphemeralPanelBlocks(longPanel, {
      sentryOrg: "moego-ey",
      multicaWebBase: "https://multica.devops.moego.dev/finance",
      panelId: "abcdef123456",
      receiptThreadTs: "1797557365.647639",
    }) as Array<Record<string, unknown>>;
    const prButton = ((built.find((b) => b.type === "actions")!.elements) as Array<{ value?: string }>)[0]!;
    expect(String(prButton.value).length).toBeLessThanOrEqual(1900);

    expect(parseDigestPanelValue(JSON.stringify({ g: "x", items: [{ s: "1", k: "A", prs: [["..", "1", 0, ""]] }] }))).toBeNull();
    expect(parseDigestPanelValue(JSON.stringify({ g: "x", items: Array.from({ length: 6 }, (_, i) => ({ s: String(i + 1), k: `A-${i}` })) }))).toBeNull();
  });
});
