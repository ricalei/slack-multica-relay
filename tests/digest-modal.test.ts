import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { acceptDigestSnapshot, loadDigestSnapshot, type DigestSnapshotRuntime } from "../src/digest-snapshot.js";
import {
  DIGEST_MODAL_CALLBACK_ID,
  DIGEST_MODAL_FILTER_GROUP_ACTION_ID,
  DIGEST_MODAL_FILTER_OWNER_ACTION_ID,
  DIGEST_MODAL_OPEN_ACTION_ID,
  routeDigestModalInteractivity,
  type DigestModalRuntime,
} from "../src/digest-modal.js";
import { routeSentryActionInteractivity, type SentryActionRuntime } from "../src/sentry-action.js";
import { acceptSlackInteractivity, type ReviewForwardRuntime } from "../src/review-forward.js";
import type { ThreadStore } from "../src/thread-store.js";

class MemoryStore implements ThreadStore {
  readonly data = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }
  async setIfAbsent(key: string, value: string): Promise<boolean> {
    if (this.data.has(key)) return false;
    this.data.set(key, value);
    return true;
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
  async releaseIfOwner(key: string, expectedValue: string): Promise<void> {
    if (this.data.get(key) === expectedValue) this.data.delete(key);
  }
}

const SIGNING_SECRET = "test-modal-signing-secret";
const SYNC_TOKEN = "sync-secret-token-123456";

function signSlackRequest(payloadObj: Record<string, unknown>, url = "https://example.com/api/slack/interactivity"): Request {
  const body = new URLSearchParams({ payload: JSON.stringify(payloadObj) }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac("sha256", SIGNING_SECRET).update(`v0:${ts}:${body}`).digest("hex")}`;
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": sig,
    },
    body,
  });
}

function makeSnapshotRequest(body: unknown, token = SYNC_TOKEN): Request {
  return new Request("https://example.com/api/slack/digest-snapshot", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

const SAMPLE_ITEMS = [
  {
    s: "7877321584",
    k: "BUSINESS-MOBILE-7D7",
    g: "pr",
    o: "Jeason / rica",
    f: "FIN-286",
    m: "01a28000-0000-0000-0000-000000000001",
    src: "resolver",
    prs: [
      ["moego-mobile", "3121", false, "Upgrade Stripe Terminal SDK"],
      ["moego-client-web", "434", true, "Client web companion fix"],
    ],
  },
  {
    s: "7899001122",
    k: "BUSINESS-MOBILE-5ES",
    g: "pr",
    o: "perqin / yueyue",
    f: "FIN-361",
    m: "01a28000-0000-0000-0000-000000000002",
    prs: [["moego-mobile", "3121", false, "Shared PR should be deduplicated"]],
  },
  {
    s: "7603235679",
    k: "CLIENT-WEB-DJ",
    g: "decision",
    o: "Jeason",
    f: "FIN-256",
    m: "01a28000-0000-0000-0000-000000000003",
    d: "① 现象：Safari Apple Pay 拒付后报 InvalidAccessError\n② 原因：payOrder 400 未调 actions.reject()\n③ 建议：补精准降噪或修复弹窗关闭",
    prs: [],
  },
];

describe("digest-snapshot & digest-modal end-to-end", () => {
  it("validates auth and payload on POST /api/slack/digest-snapshot and deduplicates shared PRs", async () => {
    const store = new MemoryStore();
    const runtime: DigestSnapshotRuntime = { syncToken: SYNC_TOKEN, store, fetchImpl: fetch };

    const unauth = await acceptDigestSnapshot(makeSnapshotRequest({ title: "t", items: SAMPLE_ITEMS }, "wrong"), runtime);
    expect(unauth.status).toBe(401);

    const badRepo = await acceptDigestSnapshot(
      makeSnapshotRequest({ title: "t", items: [{ s: "123", k: "X-1", g: "pr", o: "rica", prs: [["..", "1", false, ""]] }] }),
      runtime,
    );
    expect(badRepo.status).toBe(400);

    const ok = await acceptDigestSnapshot(makeSnapshotRequest({ title: "FinTech 快捷处置面板", items: SAMPLE_ITEMS }), runtime);
    expect(ok.status).toBe(200);
    const json = (await ok.json()) as { ok: boolean; snapshot_id: string; item_count: number };
    expect(json.ok).toBe(true);
    expect(json.item_count).toBe(3);

    const saved = await loadDigestSnapshot(store, json.snapshot_id);
    expect(saved?.items[0]?.prs).toHaveLength(2);
    // Shared PR #3121 on second item is deduplicated to prevent duplicate Slack action_id
    expect(saved?.items[1]?.prs).toHaveLength(0);
    expect(saved?.items[2]?.detail).toContain("Safari Apple Pay");
  });

  it("opens Slack native Modal, filters by group & owner, and handles PR forward + Sentry update inside Modal", async () => {
    const store = new MemoryStore();
    const snapResp = await acceptDigestSnapshot(
      makeSnapshotRequest({ title: "FinTech 快捷处置面板", items: SAMPLE_ITEMS }),
      { syncToken: SYNC_TOKEN, store, fetchImpl: fetch },
    );
    const { snapshot_id: snapshotId } = (await snapResp.json()) as { snapshot_id: string };

    const slackCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const sentryCalls: Array<{ method: string; body?: Record<string, unknown> }> = [];
    let sentryStatus: Record<string, unknown> = {
      id: "7603235679",
      shortId: "CLIENT-WEB-DJ",
      permalink: "https://moego-ey.sentry.io/issues/7603235679/",
      project: { slug: "client-web" },
      status: "unresolved",
      substatus: "ongoing",
      statusDetails: {},
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      if (url.startsWith("https://slack.com/api/")) {
        slackCalls.push({ url, body: parsedBody ?? {} });
        return Response.json({ ok: true, ts: "1797580000.000100" });
      }
      if (url.startsWith("https://sentry.io/api/0/")) {
        sentryCalls.push({ method, body: parsedBody });
        if (method === "PUT" && parsedBody) {
          sentryStatus = { ...sentryStatus, ...parsedBody };
        }
        return Response.json(sentryStatus);
      }
      return Response.json({ ok: true });
    };

    const modalRuntime: DigestModalRuntime = {
      signingSecrets: [SIGNING_SECRET],
      botToken: "xoxb-test",
      sentryOrg: "moego-ey",
      multicaWebBase: "https://multica.devops.moego.dev/finance",
      teamId: "T01",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      blockedSenderIds: new Set(),
      allowedChannelIds: new Set(["C0CLX3BH0Q7"]),
      store,
      fetchImpl: mockFetch,
    };

    // 1. Click single primary button -> views.open
    const openReq = signSlackRequest({
      type: "block_actions",
      trigger_id: "trig-123",
      team: { id: "T01" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CLX3BH0Q7" },
      message: { ts: "1797577000.000100", thread_ts: "1797557365.647639" },
      actions: [{ action_id: DIGEST_MODAL_OPEN_ACTION_ID, value: `snap:${snapshotId}` }],
    });
    const openResp = await routeDigestModalInteractivity(openReq, async () => new Response("fallback", { status: 404 }), modalRuntime);
    expect(openResp.status).toBe(200);
    const openCall = slackCalls.find((c) => c.url.endsWith("/views.open"));
    expect(openCall).toBeTruthy();
    const openedView = openCall!.body.view as {
      callback_id: string;
      private_metadata: string;
      blocks: Array<Record<string, unknown>>;
    };
    expect(openedView.callback_id).toBe(DIGEST_MODAL_CALLBACK_ID);
    const viewJson = JSON.stringify(openedView);
    expect(viewJson).toContain("负责人：*Jeason / rica*");
    expect(viewJson).toContain("📤 转发 2 个 PR（#3121 / #434）");
    expect(viewJson).toContain("Safari Apple Pay");

    // 2. Filter by owner "rica" (inside "Jeason / rica") -> views.update
    const filterReq = signSlackRequest({
      type: "block_actions",
      team: { id: "T01" },
      user: { id: "U05GLCUAUTU" },
      view: { id: "V001", callback_id: DIGEST_MODAL_CALLBACK_ID, private_metadata: openedView.private_metadata },
      actions: [{ action_id: DIGEST_MODAL_FILTER_OWNER_ACTION_ID, selected_option: { value: "rica" } }],
    });
    const filterResp = await routeDigestModalInteractivity(filterReq, async () => new Response("fallback", { status: 404 }), modalRuntime);
    expect(filterResp.status).toBe(200);
    const filterCall = slackCalls.filter((c) => c.url.endsWith("/views.update")).at(-1)!;
    const filteredView = filterCall.body.view as { private_metadata: string; blocks: Array<Record<string, unknown>> };
    expect(JSON.stringify(filteredView.blocks)).toContain("BUSINESS-MOBILE-7D7");
    expect(JSON.stringify(filteredView.blocks)).not.toContain("CLIENT-WEB-DJ");

    // 3. Filter group back to "all" & owner "all"
    const resetGroupReq = signSlackRequest({
      type: "block_actions",
      team: { id: "T01" },
      user: { id: "U05GLCUAUTU" },
      view: { id: "V001", callback_id: DIGEST_MODAL_CALLBACK_ID, private_metadata: openedView.private_metadata },
      actions: [{ action_id: DIGEST_MODAL_FILTER_GROUP_ACTION_ID, selected_option: { value: "decision" } }],
    });
    const rgResp = await routeDigestModalInteractivity(resetGroupReq, async () => new Response("fallback", { status: 404 }), modalRuntime);
    expect(rgResp.status).toBe(200);
    const decisionView = (slackCalls.filter((c) => c.url.endsWith("/views.update")).at(-1)!.body.view as {
      private_metadata: string;
      blocks: Array<Record<string, unknown>>;
    });
    expect(JSON.stringify(decisionView.blocks)).toContain("CLIENT-WEB-DJ");
    expect(JSON.stringify(decisionView.blocks)).not.toContain("BUSINESS-MOBILE-7D7");

    // 4. Click merged 2-PR forward button INSIDE Modal (no channel, no message, no response_url!)
    const prActionsBlock = openedView.blocks.find(
      (b) => b.type === "actions" && JSON.stringify(b).includes("fintech_forward_pr_review:batch:"),
    ) as { elements: Array<{ action_id: string; value: string }> };
    const prBtn = prActionsBlock.elements.find((e) => e.action_id.startsWith("fintech_forward_pr_review:batch:"))!;
    const rfRuntime: ReviewForwardRuntime = {
      signingSecrets: [SIGNING_SECRET],
      botToken: "xoxb-test",
      teamId: "T01",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store,
      fetchImpl: mockFetch,
    };
    const prReq = signSlackRequest({
      type: "block_actions",
      team: { id: "T01" },
      user: { id: "U05GLCUAUTU" },
      view: { id: "V001", callback_id: DIGEST_MODAL_CALLBACK_ID, private_metadata: openedView.private_metadata },
      actions: [{ action_id: prBtn.action_id, value: prBtn.value }],
    });
    const prResp = await acceptSlackInteractivity(prReq, rfRuntime);
    expect(prResp.status).toBe(200);
    // Forwarded to #fintech-eng + receipt posted to original thread C0CLX3BH0Q7 / 1797557365.647639 + views.update flipped button
    const engPost = slackCalls.find((c) => c.url.endsWith("/chat.postMessage") && c.body.channel === "C09QB3843DG");
    const receiptPost = slackCalls.find(
      (c) => c.url.endsWith("/chat.postMessage") && c.body.channel === "C0CLX3BH0Q7" && c.body.thread_ts === "1797557365.647639",
    );
    expect(engPost).toBeTruthy();
    expect(receiptPost).toBeTruthy();
    const updatedAfterPr = slackCalls.filter((c) => c.url.endsWith("/views.update")).at(-1)!.body.view;
    expect(JSON.stringify(updatedAfterPr)).toContain("✅ 已转发 2 个 PR");

    // 5. Select Sentry "a10" INSIDE Modal (no channel, no message, no response_url!)
    const sentryRuntime: SentryActionRuntime = {
      signingSecrets: [SIGNING_SECRET],
      botToken: "xoxb-test",
      sentryBaseUrl: "https://sentry.io",
      sentryToken: "sntrys_test",
      sentryOrg: "moego-ey",
      allowedProjects: new Set(["client-web"]),
      teamId: "T01",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      blockedSenderIds: new Set(),
      allowedChannelIds: new Set(["C0CLX3BH0Q7"]),
      store,
      fetchImpl: mockFetch,
    };
    const sentryReq = signSlackRequest({
      type: "block_actions",
      team: { id: "T01" },
      user: { id: "U05GLCUAUTU" },
      view: { id: "V001", callback_id: DIGEST_MODAL_CALLBACK_ID, private_metadata: decisionView.private_metadata },
      actions: [
        {
          action_id: "fintech_sentry_action:7603235679",
          selected_option: { value: "a10|7603235679|01a28000-0000-0000-0000-000000000003|FIN-256" },
        },
      ],
    });
    const sentryResp = await routeSentryActionInteractivity(sentryReq, async () => new Response("fallback", { status: 404 }), sentryRuntime);
    expect(sentryResp.status).toBe(200);
    expect(sentryCalls.some((c) => c.method === "PUT")).toBe(true);
    const sentryReceipt = slackCalls.filter(
      (c) =>
        c.url.endsWith("/chat.postMessage") &&
        c.body.channel === "C0CLX3BH0Q7" &&
        c.body.thread_ts === "1797557365.647639" &&
        String(c.body.text).includes("CLIENT-WEB-DJ"),
    );
    expect(sentryReceipt).toHaveLength(1);
    const updatedAfterSentry = slackCalls.filter((c) => c.url.endsWith("/views.update")).at(-1)!.body.view;
    expect(JSON.stringify(updatedAfterSentry)).toContain("🔕 已归档(10次后)");

    // 6. Duplicate PR forward click inside Modal (no response_url) updates Modal notice cleanly
    const dupPrReq = signSlackRequest({
      type: "block_actions",
      team: { id: "T01" },
      user: { id: "U05GLCUAUTU" },
      view: { id: "V001", callback_id: DIGEST_MODAL_CALLBACK_ID, private_metadata: openedView.private_metadata },
      actions: [{ action_id: prBtn.action_id, value: prBtn.value }],
    });
    const dupPrResp = await acceptSlackInteractivity(dupPrReq, rfRuntime);
    expect(dupPrResp.status).toBe(200);
    const dupView = slackCalls.filter((c) => c.url.endsWith("/views.update")).at(-1)!.body.view;
    expect(JSON.stringify(dupView)).toContain("无需重复发送");
  });

  it("hardens owner='all' dedup, views.open network failure, auth on done buttons, and stale Modal done sync", async () => {
    const store = new MemoryStore();
    const snapResp = await acceptDigestSnapshot(
      makeSnapshotRequest({
        title: "t",
        items: [
          { s: "111", k: "CLIENT-WEB-1", g: "decision", o: "all / rica", prs: [] },
        ],
      }),
      { syncToken: SYNC_TOKEN, store, fetchImpl: fetch },
    );
    const { snapshot_id: snapshotId } = (await snapResp.json()) as { snapshot_id: string };
    expect(snapshotId).toHaveLength(32);

    const notices: string[] = [];
    const viewsCalls: Array<Record<string, unknown>> = [];
    const modalRuntime: DigestModalRuntime = {
      signingSecrets: [SIGNING_SECRET],
      botToken: "xoxb-test",
      sentryOrg: "moego-ey",
      multicaWebBase: "https://multica.devops.moego.dev/finance",
      teamId: "T01",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      blockedSenderIds: new Set(),
      allowedChannelIds: new Set(["C0CLX3BH0Q7"]),
      store,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/views.open")) {
          viewsCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          throw new Error("network_timeout");
        }
        if (url.startsWith("https://hooks.slack.com/")) {
          notices.push(String(init?.body ?? ""));
        }
        return Response.json({ ok: true });
      },
    };

    const openReq = signSlackRequest({
      type: "block_actions",
      trigger_id: "trig-err",
      team: { id: "T01" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CLX3BH0Q7" },
      response_url: "https://hooks.slack.com/actions/T01/B01/xyz",
      message: { ts: "1797577000.000100", thread_ts: "1797557365.647639" },
      actions: [{ action_id: DIGEST_MODAL_OPEN_ACTION_ID, value: `snap:${snapshotId}` }],
    });
    const resp = await routeDigestModalInteractivity(openReq, async () => new Response("fallback", { status: 404 }), modalRuntime);
    expect(resp.status).toBe(200);
    // P1-1: network throw caught cleanly and sends notice instead of 500
    expect(notices.some((n) => n.includes("打开快捷处置弹窗失败"))).toBe(true);
    // P0-3: owner token "all" encoded as "o:all", zero duplicate option values
    const view = viewsCalls[0]!.view as { blocks: Array<{ elements?: Array<{ action_id?: string; options?: Array<{ value: string }> }> }> };
    const ownerSelect = view.blocks[0]!.elements!.find((e) => e.action_id === DIGEST_MODAL_FILTER_OWNER_ACTION_ID)!;
    const vals = ownerSelect.options!.map((o) => o.value);
    expect(new Set(vals).size).toBe(vals.length);
    expect(vals).toContain("all");
    expect(vals).toContain("o:all");

    // P1-5 & P0-2: blocked user on DONE button rejected without touching views.update
    const updatedViews: unknown[] = [];
    const rfBlocked = await acceptSlackInteractivity(
      signSlackRequest({
        type: "block_actions",
        team: { id: "T01" },
        user: { id: "U_BLOCKED" },
        view: { id: "V002", callback_id: DIGEST_MODAL_CALLBACK_ID, private_metadata: JSON.stringify({ id: snapshotId, g: "all", o: "all", c: "C0CLX3BH0Q7", t: "1797557365.647639" }) },
        actions: [{ action_id: "fintech_forward_pr_done:modal:111", value: "111" }],
      }),
      {
        signingSecrets: [SIGNING_SECRET],
        botToken: "xoxb-test",
        teamId: "T01",
        allowedSenderIds: new Set(["U05GLCUAUTU", "U_BLOCKED"]),
        blockedSenderIds: new Set(["U_BLOCKED"]),
        allowedChannelIds: new Set(["C0CLX3BH0Q7"]),
        targetChannelId: "C09QB3843DG",
        subteamId: "S1",
        subteamHandle: "fe",
        workspaceUrl: "https://moegoworkspace.slack.com",
        store,
        fetchImpl: async (input) => {
          if (String(input).endsWith("/views.update")) updatedViews.push(input);
          return Response.json({ ok: true });
        },
      },
    );
    expect(rfBlocked.status).toBe(200);
    expect(updatedViews).toHaveLength(0);

    // P1-6: stale Modal dropdown hitting doneKey flips item to done via views.update
    await store.set("sentry_action_done:moego-ey:111:1797557365.647639", "af");
    const staleViews: Array<Record<string, unknown>> = [];
    const staleResp = await routeSentryActionInteractivity(
      signSlackRequest({
        type: "block_actions",
        team: { id: "T01" },
        user: { id: "U05GLCUAUTU" },
        view: { id: "V002", callback_id: DIGEST_MODAL_CALLBACK_ID, private_metadata: JSON.stringify({ id: snapshotId, g: "all", o: "all", c: "C0CLX3BH0Q7", t: "1797557365.647639" }) },
        actions: [{ action_id: "fintech_sentry_action:111", selected_option: { value: "r|111||" } }],
      }),
      async () => new Response("fallback", { status: 404 }),
      {
        signingSecrets: [SIGNING_SECRET],
        botToken: "xoxb-test",
        sentryBaseUrl: "https://sentry.io",
        sentryToken: "tok",
        sentryOrg: "moego-ey",
        allowedProjects: new Set(["client-web"]),
        teamId: "T01",
        allowedSenderIds: new Set(["U05GLCUAUTU"]),
        blockedSenderIds: new Set(),
        allowedChannelIds: new Set(["C0CLX3BH0Q7"]),
        store,
        fetchImpl: async (input, init) => {
          if (String(input).endsWith("/views.update")) {
            staleViews.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          }
          return Response.json({ ok: true });
        },
      },
    );
    expect(staleResp.status).toBe(200);
    expect(staleViews).toHaveLength(1);
    expect(JSON.stringify(staleViews[0])).toContain("📦 已永久归档");
  });
});
