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
import {
  buildBatchReviewForwardMessage,
  buildReviewForwardMessage,
  parseReviewForwardBatch,
} from "../src/review-forward-format.js";

describe("review button wire format", () => {
  const parse = (value: unknown) => parseReviewForwardBatch(JSON.stringify(value));
  const opts = { subteamId: "S1", subteamHandle: "frontend", clickerUserId: "U1" };
  const legacy = JSON.parse(samplePayload(true).actions[0]!.value);
  const compact = {
    r: "moego-online-booking-client-web", n: "1371", d: 1, s: legacy.summary,
    src: "r", sid: legacy.short_id, id: legacy.ident, m: "fin-131", si: "7878254198",
  };

  it("preserves single PR links, labels, summary cap and legacy field precedence", () => {
    expect(parse(compact)).toEqual(parse(legacy));
    expect(buildBatchReviewForwardMessage(parse(compact)!, opts)).toEqual(buildReviewForwardMessage(legacy, opts));
    expect(parse({ ...legacy, r: "../bad", n: -1, d: false, s: "other", m: "other", si: "2" })).toEqual(parse(legacy));
    expect(parse({ ...compact, pr_url: "invalid" })).toBeNull();
    expect(parse({ ...compact, s: "x".repeat(600) })?.prs[0]?.summary).toHaveLength(500);
    expect(parse({ r: "a.b_c-d", n: 7, si: 3 })?.sentry_url).toBe("https://moego-ey.sentry.io/issues/3/");
  });

  it("accepts mixed batches in order, dedupes, and enforces batch limits before deduplication", () => {
    const other = { pr_url: "https://github.com/MoeGolibrary/desktop/pull/2", summary: "第二处" };
    const old = parse({ ...legacy, prs: [legacy, other] })!;
    const batch = parse({ ...compact, p: [compact, legacy, { r: "desktop", n: 2, s: other.summary }] })!;
    expect(batch).toEqual(old);
    expect(buildBatchReviewForwardMessage(batch, opts)).toEqual(buildBatchReviewForwardMessage(old, opts));
    expect(parse({ prs: [compact, other] })?.prs).toEqual(old.prs);
    expect(parse({ p: Array(5).fill(compact) })?.prs).toHaveLength(1);
    for (const p of [[], Array(6).fill(compact), "bad", null]) expect(parse({ ...compact, p })).toBeNull();
  });

  it("rejects dot segments in legacy URLs, including mixed batches", () => {
    for (const repo of [".", "..", "a..b"]) {
      const pr_url = `https://github.com/MoeGolibrary/${repo}/pull/1`;
      expect(parse({ ...compact, pr_url })).toBeNull();
      expect(parse({ prs: [legacy, { pr_url }] })).toBeNull();
      expect(parse({ p: [compact, { pr_url }] })).toBeNull();
    }
    expect(parse({ pr_url: "https://github.com/MoeGolibrary/a.b/pull/1/" })?.prs[0]?.pr_repo).toBe("a.b");
  });

  it("rejects unsafe PR components and drops malformed short issue links", () => {
    for (const bad of ["x/y", "a..b", ".", "..", "x?y", "x#y", "x@y", "a b", " x", "a\n", ["repo"], null]) {
      expect(parse({ ...compact, r: bad })).toBeNull();
      expect(parse({ p: [legacy, { ...compact, r: bad }] })).toBeNull();
      expect(parse({ ...compact, m: bad })?.multica_url).toBeUndefined();
      expect(parse({ ...compact, sid: bad })?.short_id).toBeUndefined();
      expect(parse({ ...compact, id: bad })?.ident).toBeUndefined();
    }
    for (const bad of ["0", "01", "-2", " 1", "1/2", "1?", "1#x", "1..", "1\n", "abc", "１", 1.5, [1], null]) {
      expect(parse({ ...compact, n: bad })).toBeNull();
      expect(parse({ ...compact, si: bad })?.sentry_url).toBeUndefined();
    }
    for (const m of ["abc", "a".repeat(81), "abcd/../abc", "abcd?foo", "abcd@foo", "abcd#foo", "abcd foo"]) {
      expect(parse({ ...compact, m })?.multica_url).toBeUndefined();
    }
    expect(parse({ ...compact, si: "1".repeat(22) })?.sentry_url).toBeUndefined();
    expect(parse({ ...compact, m: "Ab_1-2", si: "1".repeat(21) })?.multica_url)
      .toBe("https://multica.devops.moego.dev/finance/issues/Ab_1-2");
  });
});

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

  it("forwards PR with usergroup mention, sends only a private receipt, updates button, and dedups repeat clicks", async () => {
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
        if (url.includes("conversations.history")) {
          return Response.json({ ok: true, messages: [{ ...samplePayload().message, text: "最新看板" }] });
        }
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

    expect(calls.filter((c) => c.url.endsWith("/chat.postMessage"))).toHaveLength(1);
    const receipt = calls.find((c) => c.url.endsWith("/chat.postEphemeral"));
    expect(receipt?.body).toMatchObject({ user: samplePayload().user.id, channel: samplePayload().channel.id });
    expect(receipt?.body.thread_ts).toBeUndefined();
    expect(receipt?.body.text).toContain("/archives/C09QB3843DG/p1796875000123456");

    const update = calls.find((c) => c.url.endsWith("/chat.update"));
    expect(update?.body.text).toBe("最新看板");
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

  it("keeps a private link on failed update and falls back privately on ephemeral errors", async () => {
    const payload = { ...samplePayload(), container: { thread_ts: "1796860000.000001" } };
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const runtime = loadReviewForwardRuntime({
      SLACK_INTERN_SIGNING_SECRET: "intern-secret", SLACK_INTERN_BOT_TOKEN: "test",
      SLACK_TEAM_ID: payload.team.id, RELAY_OWNER_SLACK_USER_ID: payload.user.id,
    }, async (input, init) => {
      const url = String(input);
      calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      if (url.includes("conversations.replies")) return Response.json({ ok: true, messages: [payload.message] });
      if (url.endsWith("/chat.update") || url.endsWith("/chat.postEphemeral")) {
        return Response.json({ ok: false, error: "message_not_found" });
      }
      return Response.json({ ok: true, ts: "1796875001.123456" });
    }, new MemoryThreadStore());
    await acceptSlackInteractivity(makeClickRequest(payload, "intern-secret"), runtime);
    expect(calls.filter((c) => c.url.endsWith("/chat.postMessage"))).toHaveLength(1);
    expect(calls.find((c) => c.url.endsWith("/chat.update"))?.body.ts).toBe(payload.message.ts);
    expect(calls.find((c) => c.url.endsWith("/chat.postEphemeral"))?.body).toMatchObject({
      channel: payload.channel.id, user: payload.user.id, thread_ts: payload.container.thread_ts,
    });
    expect(calls.find((c) => c.url === payload.response_url)?.body).toMatchObject({
      response_type: "ephemeral", replace_original: false, text: expect.stringContaining("/p1796875001123456"),
    });
  });

  it("never replays the click snapshot when watch has retired a button or the read failed", async () => {
    for (const readFailed of [true, false]) {
      const payload = samplePayload();
      const calls: string[] = [];
      const runtime = loadReviewForwardRuntime({
        SLACK_INTERN_SIGNING_SECRET: "intern-secret", SLACK_INTERN_BOT_TOKEN: "test",
        SLACK_TEAM_ID: payload.team.id, RELAY_OWNER_SLACK_USER_ID: payload.user.id,
      }, async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("conversations.history")) {
          expect(new URL(url).searchParams.get("latest")).toBe(payload.message.ts);
          return readFailed ? Response.json({ ok: false, error: "ratelimited" }) :
            Response.json({ ok: true, messages: [{ ts: payload.message.ts, blocks: [{ type: "markdown", text: "已闭单" }] }] });
        }
        return Response.json({ ok: true, ts: "1796875001.123456" });
      }, new MemoryThreadStore());
      await acceptSlackInteractivity(makeClickRequest(payload, "intern-secret"), runtime);
      expect(calls.filter((url) => url.endsWith("/chat.postMessage"))).toHaveLength(1);
      expect(calls.some((url) => url.endsWith("/chat.postEphemeral"))).toBe(true);
      expect(calls.some((url) => url.endsWith("/chat.update"))).toBe(false);
    }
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
        if (String(input).includes("conversations.history")) {
          return Response.json({ ok: true, messages: [{ ...payload.message, blocks: [
            ...payload.message.blocks, { type: "context", elements: [{ type: "mrkdwn", text: "已闭单 1" }] },
          ] }] });
        }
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
    expect(JSON.stringify(upd!.body.blocks)).toContain("已闭单 1");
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
    const receipt = calls.find((c) => c.url.endsWith("/chat.postEphemeral"));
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

  it("forwards a multi-PR batch in one combined #fintech-eng message, dedups partial overlaps, and rejects invalid URLs", async () => {
    const pr1 = "https://github.com/MoeGolibrary/moego-mobile/pull/3121";
    const pr2 = "https://github.com/MoeGolibrary/moego-finance-kit/pull/434";
    const batchActionId = `${REVIEW_FORWARD_ACTION_PREFIX}:batch:a1b2c3d4e5f6`;
    const batchVal = JSON.stringify({
      prs: [
        { pr_url: pr1, pr_num: "3121", is_draft: false, summary: "端上升级 SDK 依赖" },
        { pr_url: pr2, pr_num: "434", is_draft: true, summary: "底座兼容 Stripe Terminal" },
      ],
      pr_source: "resolver",
      short_id: "BUSINESS-MOBILE-7D7",
      ident: "FIN-286",
      multica_url: "https://multica.devops.moego.dev/finance/issues/fin-286",
      sentry_url: "https://moego-ey.sentry.io/issues/7766644750/",
    });
    const batchPayload = {
      type: "block_actions",
      team: { id: "T011CF3CMJN" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CLX3BH0Q7" },
      response_url: "https://hooks.slack.com/actions/T1/B1/abc",
      message: {
        ts: "1797557681.447799",
        thread_ts: "1797557365.647639",
        text: "闭环进度",
        blocks: [
          {
            type: "actions",
            elements: [
              { type: "button", action_id: batchActionId, text: { type: "plain_text", text: "📤 转发 2 个 PR（#3121 / #434）" }, value: batchVal },
              { type: "static_select", action_id: "fintech_sentry_action:7766644750" },
            ],
          },
        ],
      },
      actions: [{ action_id: batchActionId, value: batchVal }],
    };

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const store = new MemoryThreadStore();
    const runtime: ReviewForwardRuntime = {
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      teamId: "T011CF3CMJN",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store,
      fetchImpl: async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url: String(input), body });
        if (String(input).includes("conversations.replies")) {
          return Response.json({ ok: true, messages: [batchPayload.message] });
        }
        return Response.json({ ok: true, ts: "1797560000.123456" });
      },
    };

    // 1. Full 2-PR combined forward
    const res = await acceptSlackInteractivity(makeClickRequest(batchPayload, "intern-secret"), runtime);
    expect(res.status).toBe(200);
    const engPost = calls.find((c) => c.url.endsWith("chat.postMessage") && c.body.channel === "C09QB3843DG");
    expect(String(engPost?.body.text)).toContain(pr1);
    expect(String(engPost?.body.text)).toContain(pr2);
    expect(String(engPost?.body.text)).toContain("[Draft]");
    const receipt = calls.find((c) => c.url.endsWith("chat.postEphemeral") && c.body.channel === "C0CLX3BH0Q7");
    expect(calls.filter((c) => c.url.endsWith("/chat.postMessage"))).toHaveLength(1);
    expect(receipt?.body).toMatchObject({ thread_ts: batchPayload.message.thread_ts, user: batchPayload.user.id });
    expect(receipt?.body.text).toContain("/archives/C09QB3843DG/p1797560000123456");
    expect(String(receipt?.body.text)).toContain("PR #3121");
    expect(String(receipt?.body.text)).toContain("PR #434");
    const upd = calls.find((c) => c.url.endsWith("chat.update"));
    const updElems = ((upd?.body.blocks as Array<{ elements?: Array<Record<string, unknown>> }>)[0]?.elements) ?? [];
    expect((updElems[0]?.text as { text: string }).text).toBe("✅ 已转发 2 个 PR");
    expect(updElems[1]?.action_id).toBe("fintech_sentry_action:7766644750");

    // 2. Partial dedup: if pr2 already forwarded, only pr1 is sent
    const partialStore = new MemoryThreadStore();
    await partialStore.set(`review_forward:${pr2}`, "earlier-user", 3600);
    calls.length = 0;
    const res2 = await acceptSlackInteractivity(
      makeClickRequest(batchPayload, "intern-secret"),
      { ...runtime, store: partialStore },
    );
    expect(res2.status).toBe(200);
    const engPost2 = calls.find((c) => c.url.endsWith("chat.postMessage") && c.body.channel === "C09QB3843DG");
    expect(String(engPost2?.body.text)).toContain(pr1);
    expect(String(engPost2?.body.text)).not.toContain(pr2);
    const receipt2 = calls.find((c) => c.url.endsWith("chat.postEphemeral") && c.body.channel === "C0CLX3BH0Q7");
    expect(String(receipt2?.body.text)).toContain("另跳过 1 个已转发 PR");

    // 3. Reject batch containing any non-MoeGolibrary URL
    const evilVal = JSON.stringify({ prs: [{ pr_url: pr1 }, { pr_url: "https://github.com/evil/repo/pull/1" }] });
    const evilPayload = { ...batchPayload, actions: [{ action_id: batchActionId, value: evilVal }] };
    calls.length = 0;
    const res3 = await acceptSlackInteractivity(makeClickRequest(evilPayload, "intern-secret"), runtime);
    expect(res3.status).toBe(200);
    expect(calls.some((c) => c.url.endsWith("chat.postMessage"))).toBe(false);
    const eph = calls.find((c) => c.url.endsWith("chat.postEphemeral"));
    expect(eph?.body.thread_ts).toBe("1797557365.647639");
    expect(String(eph?.body.text)).toContain("MoeGolibrary");
  });

  it("routes review_group=fintech-back-end to S07L9RD5UF2 and rejects unlisted review groups", async () => {
    const store = new MemoryThreadStore();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const backendActionId = "fintech_forward_pr_review:moego-svc-payment:88";
    const backendVal = JSON.stringify({
      r: "moego-svc-payment",
      n: "88",
      s: "修复幂等键",
      sid: "BE-ORDER-1",
      id: "FIN-901",
      src: "r",
      review_group: "fintech-back-end",
    });
    const makePayload = (value: string) => ({
      type: "block_actions",
      team: { id: "T011CF3CMJN" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CF1GWLV5G" },
      response_url: "https://hooks.slack.com/actions/T011CF3CMJN/999/xyz",
      message: {
        ts: "1797906700.000100",
        thread_ts: "1797906629.999729",
        blocks: [{ type: "actions", elements: [{ type: "button", action_id: backendActionId, value }] }],
      },
      actions: [{ action_id: backendActionId, value }],
    });
    const runtime: ReviewForwardRuntime = {
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      teamId: "T011CF3CMJN",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store,
      fetchImpl: async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url: String(input), body });
        if (String(input).includes("conversations.replies")) {
          return Response.json({ ok: true, messages: [makePayload(backendVal).message] });
        }
        return Response.json({ ok: true, ts: "1797906800.123456" });
      },
    };

    const res = await acceptSlackInteractivity(makeClickRequest(makePayload(backendVal), "intern-secret"), runtime);
    expect(res.status).toBe(200);
    const engPost = calls.find((c) => c.url.endsWith("chat.postMessage") && c.body.channel === "C09QB3843DG");
    expect(String(engPost?.body.text)).toContain("<!subteam^S07L9RD5UF2>");
    expect(String(engPost?.body.text)).not.toContain("S072KGYD1AB");
    expect(JSON.stringify(engPost?.body.blocks)).toContain('"usergroup_id":"S07L9RD5UF2"');
    const receipt = calls.find((c) => c.url.endsWith("chat.postEphemeral") && c.body.channel === "C0CF1GWLV5G");
    expect(String(receipt?.body.text)).toContain("@fintech-back-end");

    // Unlisted / malformed review_group must fail closed without posting to #fintech-eng
    for (const badGroup of ["everyone-ops", "S07L9RD5UF2", "   ", 123, true, []]) {
      calls.length = 0;
      const badVal = JSON.stringify({ r: "moego-svc-payment", n: "89", review_group: badGroup });
      const resBad = await acceptSlackInteractivity(makeClickRequest(makePayload(badVal), "intern-secret"), runtime);
      expect(resBad.status).toBe(200);
      expect(calls.some((c) => c.url.endsWith("chat.postMessage"))).toBe(false);
    }

    // Case/whitespace-normalized review_group + malformed backend env fallback + multi-PR batch
    calls.length = 0;
    const batchVal = JSON.stringify({
      p: [
        { r: "moego-svc-payment", n: "90", s: "fix a" },
        { r: "moego-svc-order-v2", n: "91", s: "fix b" },
      ],
      review_group: " FINTECH-BACK-END ",
    });
    const resBatch = await acceptSlackInteractivity(
      makeClickRequest(makePayload(batchVal), "intern-secret"),
      { ...runtime, backendSubteamId: "not-a-subteam", backendSubteamHandle: "@bad`handle" },
    );
    expect(resBatch.status).toBe(200);
    const batchPost = calls.find((c) => c.url.endsWith("chat.postMessage") && c.body.channel === "C09QB3843DG");
    expect(String(batchPost?.body.text)).toContain("<!subteam^S07L9RD5UF2>");
    const batchReceipt = calls.find((c) => c.url.endsWith("chat.postEphemeral") && c.body.channel === "C0CF1GWLV5G");
    expect(String(batchReceipt?.body.text)).toContain("@fintech-back-end");

    // P1-7: same PR forwarded to frontend can still be forwarded to backend, and HTTP 429 releases dedup lock for retry
    calls.length = 0;
    const sharedPrValFe = JSON.stringify({ r: "moego-svc-payment", n: "99", review_group: "fintech-front-end" });
    const sharedPrValBe = JSON.stringify({ r: "moego-svc-payment", n: "99", review_group: "fintech-back-end" });
    await acceptSlackInteractivity(makeClickRequest(makePayload(sharedPrValFe), "intern-secret"), runtime);
    expect(calls.filter((c) => c.url.endsWith("chat.postMessage"))).toHaveLength(1);
    let post429Once = true;
    const retryRuntime: ReviewForwardRuntime = {
      ...runtime,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        calls.push({ url, body });
        if (url.endsWith("chat.postMessage") && post429Once) {
          post429Once = false;
          return new Response("rate limited", { status: 429 });
        }
        return Response.json({ ok: true, ts: "1797906801.123456" });
      },
    };
    await acceptSlackInteractivity(makeClickRequest(makePayload(sharedPrValBe), "intern-secret"), retryRuntime);
    await acceptSlackInteractivity(makeClickRequest(makePayload(sharedPrValBe), "intern-secret"), retryRuntime);
    const bePosts = calls.filter((c) => c.url.endsWith("chat.postMessage") && String(c.body.text).includes("S07L9RD5UF2"));
    expect(bePosts).toHaveLength(2);
  });
});
