import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  acceptSlackInteractivity,
  loadReviewForwardRuntime,
  REVIEW_FORWARD_ACTION_PREFIX,
  REVIEW_FORWARD_DONE_PREFIX,
  type ReviewForwardRuntime,
} from "../src/review-forward.js";
import { MemoryThreadStore } from "../src/thread-store.js";

function signBody(body: string, secret: string, ts = Math.floor(Date.now() / 1000)): Headers {
  const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  return new Headers({
    "content-type": "application/x-www-form-urlencoded",
    "x-slack-request-timestamp": String(ts),
    "x-slack-signature": sig,
  });
}

function makeClickRequest(payload: unknown, secret: string): Request {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  return new Request("https://relay.invalid/api/slack/interactivity", {
    method: "POST",
    headers: signBody(body, secret),
    body,
  });
}

function samplePayload(isDraft = false) {
  const btnValue = JSON.stringify({
    pr_url: "https://github.com/MoeGolibrary/moego-online-booking-client-web/pull/1371",
    pr_num: "1371",
    is_draft: isDraft,
    pr_source: "resolver",
    short_id: "ONLINE-BOOKING-CLIENT-WEB-2GZ",
    ident: "FIN-131",
    multica_url: "https://multica.devops.moego.dev/finance/issues/fin-131",
    sentry_url: "https://moego-ey.sentry.io/issues/7878254198/",
    summary: "支付确认成功后 300ms 退场窗口内重复点击防护（4 个文件，+218 / -75）",
  });
  return {
    type: "block_actions",
    team: { id: "T011CF3CMJN" },
    user: { id: "U05GLCUAUTU", name: "rica" },
    channel: { id: "C0CLX3BH0Q7" },
    response_url: "https://hooks.slack.com/actions/T1/B1/abc",
    message: {
      ts: "1796868215.804609",
      text: "FinTech Sentry 闭环日报",
      blocks: [
        { type: "markdown", text: "日报正文" },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: `${REVIEW_FORWARD_ACTION_PREFIX}:1371`,
              text: { type: "plain_text", text: "📤 转发 PR #1371 → fintech-eng" },
              value: btnValue,
            },
          ],
        },
      ],
    },
    actions: [
      {
        action_id: `${REVIEW_FORWARD_ACTION_PREFIX}:1371`,
        value: btnValue,
      },
    ],
  };
}

describe("review-forward interactivity", () => {
  it("rejects invalid Slack signature with 401", async () => {
    const req = makeClickRequest(samplePayload(), "wrong-secret");
    const runtime: ReviewForwardRuntime = {
      signingSecrets: ["real-secret"],
      botToken: "xoxb-test",
      teamId: "T011CF3CMJN",
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store: new MemoryThreadStore(),
      fetchImpl: async () => new Response(JSON.stringify({ ok: true })),
    };
    const res = await acceptSlackInteractivity(req, runtime);
    expect(res.status).toBe(401);
  });

  it("forwards PR with usergroup mention, posts thread receipt, updates button, and dedups repeat clicks", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const store = new MemoryThreadStore();
    const runtime: ReviewForwardRuntime = {
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      teamId: "T011CF3CMJN",
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url, body });
        return new Response(JSON.stringify({ ok: true, ts: "1796875000.123456" }), { status: 200 });
      },
    };

    const res1 = await acceptSlackInteractivity(makeClickRequest(samplePayload(false), "intern-secret"), runtime);
    expect(res1.status).toBe(200);

    const engPost = calls.find((c) => c.url.endsWith("/chat.postMessage") && c.body.channel === "C09QB3843DG");
    expect(engPost).toBeDefined();
    const blocks = engPost!.body.blocks as Array<{ elements: Array<{ elements: Array<Record<string, unknown>> }> }>;
    const line1 = blocks[0]!.elements[0]!.elements;
    expect(line1).toContainEqual({ type: "usergroup", usergroup_id: "S072KGYD1AB" });
    expect(line1).toContainEqual({ type: "user", user_id: "U05GLCUAUTU" });

    const receipt = calls.find((c) => c.url.endsWith("/chat.postMessage") && c.body.channel === "C0CLX3BH0Q7");
    expect(receipt).toBeDefined();
    expect(receipt!.body.thread_ts).toBe("1796868215.804609");

    const update = calls.find((c) => c.url.endsWith("/chat.update"));
    expect(update).toBeDefined();
    const updatedActions = (update!.body.blocks as Array<Record<string, unknown>>)[1] as {
      elements: Array<{ action_id: string; text: { text: string } }>;
    };
    expect(updatedActions.elements[0]!.action_id).toBe(
      `${REVIEW_FORWARD_DONE_PREFIX}:moego-online-booking-client-web:1371`,
    );
    expect(updatedActions.elements[0]!.text.text).toContain("已转发 PR #1371");

    calls.length = 0;
    const res2 = await acceptSlackInteractivity(makeClickRequest(samplePayload(false), "intern-secret"), runtime);
    expect(res2.status).toBe(200);
    expect(calls.filter((c) => c.url.endsWith("/chat.postMessage"))).toHaveLength(0);
    expect(calls.some((c) => c.url.includes("hooks.slack.com"))).toBe(true);
  });

  it("releases dedup lock when #fintech-eng post fails so retry succeeds", async () => {
    let shouldFail = true;
    const store = new MemoryThreadStore();
    const runtime: ReviewForwardRuntime = {
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      teamId: "T011CF3CMJN",
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/chat.postMessage") && shouldFail) {
          return new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, ts: "1796875001.000001" }), { status: 200 });
      },
    };

    const resFail = await acceptSlackInteractivity(makeClickRequest(samplePayload(false), "intern-secret"), runtime);
    expect(resFail.status).toBe(200);
    expect(
      await store.get("review_forward:https://github.com/MoeGolibrary/moego-online-booking-client-web/pull/1371"),
    ).toBeNull();

    shouldFail = false;
    const resRetry = await acceptSlackInteractivity(makeClickRequest(samplePayload(false), "intern-secret"), runtime);
    expect(resRetry.status).toBe(200);
    expect(
      await store.get("review_forward:https://github.com/MoeGolibrary/moego-online-booking-client-web/pull/1371"),
    ).not.toBeNull();
  });

  it("flips inline section.accessory button to ✅ 已转发 in place", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const payload = samplePayload(false);
    const btnVal = payload.actions[0]!.value;
    payload.message.blocks = [
      { type: "markdown", text: "**🔀 待合入 PR**" },
      {
        type: "section",
        text: { type: "mrkdwn", text: "• *ONLINE-BOOKING-CLIENT-WEB-2GZ*（FIN-131）" },
        accessory: {
          type: "button",
          action_id: `${REVIEW_FORWARD_ACTION_PREFIX}:1371`,
          text: { type: "plain_text", text: "📤 转发 PR #1371" },
          value: btnVal,
        },
      },
      { type: "markdown", text: "**🙋 待决策**" },
    ] as any;
    const runtime: ReviewForwardRuntime = {
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      teamId: "T011CF3CMJN",
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store: new MemoryThreadStore(),
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: true, ts: "1796875009.000001" }), { status: 200 });
      },
    };
    const res = await acceptSlackInteractivity(makeClickRequest(payload, "intern-secret"), runtime);
    expect(res.status).toBe(200);
    const upd = calls.find((c) => c.url.endsWith("/chat.update"));
    expect(upd).toBeDefined();
    const sec = (upd!.body.blocks as Array<Record<string, unknown>>)[1] as {
      accessory: { action_id: string; text: { text: string } };
    };
    expect(sec.accessory.action_id).toBe(
      `${REVIEW_FORWARD_DONE_PREFIX}:moego-online-booking-client-web:1371`,
    );
    expect(sec.accessory.text.text).toContain("已转发 PR #1371");
  });

  it("P0-3: fails closed on missing team.id, unauthorized sender, and sanitizes untrusted URLs/pr_num", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const baseRuntime = (): ReviewForwardRuntime => ({
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      teamId: "T011CF3CMJN",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store: new MemoryThreadStore(),
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: true, ts: "1796875010.000001" }), { status: 200 });
      },
    });

    // Missing team.id -> 403
    const noTeam = samplePayload(false) as Record<string, unknown>;
    delete noTeam.team;
    expect((await acceptSlackInteractivity(makeClickRequest(noTeam, "intern-secret"), baseRuntime())).status).toBe(403);

    // Unauthorized sender -> ephemeral rejection, zero channel posts
    const unauth = samplePayload(false);
    unauth.user = { id: "U_OUTSIDER", name: "outsider" };
    expect((await acceptSlackInteractivity(makeClickRequest(unauth, "intern-secret"), baseRuntime())).status).toBe(200);
    expect(calls.filter((c) => c.url.endsWith("/chat.postMessage"))).toHaveLength(0);
    expect(calls.some((c) => c.url.includes("hooks.slack.com"))).toBe(true);

    // Forged pr_num + evil multica_url/sentry_url + mrkdwn injection in summary
    calls.length = 0;
    const forged = samplePayload(false);
    forged.actions[0]!.value = JSON.stringify({
      pr_url: "https://github.com/MoeGolibrary/moego-business-mobile/pull/3099",
      pr_num: "9999|<!channel>",
      short_id: "MOBILE-1",
      ident: "FIN-134",
      multica_url: "https://evil.example/phish",
      sentry_url: "javascript:alert(1)",
      summary: "fix <!channel> & <https://evil.example|click>",
    });
    expect((await acceptSlackInteractivity(makeClickRequest(forged, "intern-secret"), baseRuntime())).status).toBe(200);
    const engPost = calls.find((c) => c.url.endsWith("/chat.postMessage") && c.body.channel === "C09QB3843DG");
    expect(engPost).toBeDefined();
    expect(String(engPost!.body.text)).not.toContain("<!channel>");
    expect(String(engPost!.body.text)).toContain("&lt;!channel&gt;");
    const blocksJson = JSON.stringify(engPost!.body.blocks);
    expect(blocksJson).not.toContain("evil.example/phish");
    expect(blocksJson).not.toContain("javascript:");
    expect(blocksJson).toContain("见 PR 描述");
    const receipt = calls.find((c) => c.url.endsWith("/chat.postMessage") && c.body.channel === "C0CLX3BH0Q7");
    expect(String(receipt!.body.text)).toContain("PR #3099");
    expect(String(receipt!.body.text)).not.toContain("9999");
  });

  it("P0-4: loadReviewForwardRuntime uses SLACK_PROGRESS_* fallbacks without mixing Rbot secrets/tokens", () => {
    const rt = loadReviewForwardRuntime({
      SLACK_INTERN_BOT_TOKEN: "   ",
      SLACK_PROGRESS_BOT_TOKEN: "xoxb-progress-only",
      SLACK_BOT_TOKEN: "xoxb-rbot-do-not-use",
      SLACK_PROGRESS_SIGNING_SECRET: "progress-sec",
      SLACK_SIGNING_SECRET: "rbot-sec-do-not-use",
      SLACK_BUG_ALLOWED_SENDER_IDS: "U1,U2",
    });
    expect(rt.botToken).toBe("xoxb-progress-only");
    expect(rt.signingSecrets).toEqual(["progress-sec"]);
    expect([...(rt.allowedSenderIds ?? [])]).toEqual(["U1", "U2"]);
  });

  it("P0-5: fails closed without store, handles store failure gracefully, and keeps lock on ambiguous timeout", async () => {
    const noStoreRuntime: ReviewForwardRuntime = {
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      teamId: "T011CF3CMJN",
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      fetchImpl: async () => new Response(JSON.stringify({ ok: true })),
    };
    expect((await acceptSlackInteractivity(makeClickRequest(samplePayload(false), "intern-secret"), noStoreRuntime)).status).toBe(503);

    // Store failure -> ephemeral retry notice, HTTP 200 (not unhandled 500)
    const calls: string[] = [];
    const brokenStore = new MemoryThreadStore();
    brokenStore.setIfAbsent = async () => {
      throw new Error("upstash_timeout");
    };
    const brokenRes = await acceptSlackInteractivity(makeClickRequest(samplePayload(false), "intern-secret"), {
      ...noStoreRuntime,
      store: brokenStore,
      fetchImpl: async (input) => {
        calls.push(String(input));
        return new Response(JSON.stringify({ ok: true }));
      },
    });
    expect(brokenRes.status).toBe(200);
    expect(calls.some((u) => u.includes("hooks.slack.com"))).toBe(true);

    // Network timeout on chat.postMessage -> does NOT release dedup lock (avoids duplicate #fintech-eng posts)
    const timeoutStore = new MemoryThreadStore();
    const timeoutRes = await acceptSlackInteractivity(makeClickRequest(samplePayload(false), "intern-secret"), {
      ...noStoreRuntime,
      store: timeoutStore,
      fetchImpl: async (input) => {
        if (String(input).endsWith("/chat.postMessage")) {
          throw new Error("AbortError: timeout");
        }
        return new Response(JSON.stringify({ ok: true }));
      },
    });
    expect(timeoutRes.status).toBe(200);
    expect(
      await timeoutStore.get("review_forward:https://github.com/MoeGolibrary/moego-online-booking-client-web/pull/1371"),
    ).not.toBeNull();
  });
});
