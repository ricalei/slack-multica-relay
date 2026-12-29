import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptSlack, consumeQueue, consumerFailure } from "../src/http.js";
vi.mock("@upstash/qstash", () => ({
  Receiver: class {
    verify = vi.fn().mockResolvedValue(true);
  },
}));
const env = {
  SLACK_SIGNING_SECRET: "test",
  SLACK_TEAM_ID: "T1",
  RELAY_OWNER_SLACK_USER_ID: "U1",
  SLACK_TARGET_USER_IDS: "U1",
  SLACK_ALLOWED_CHANNEL_IDS: "C1",
  MULTICA_API_BASE_URL: "https://multica.test",
  MULTICA_API_TOKEN: "test",
  MULTICA_WORKSPACE_ID: "ws",
  MULTICA_PROJECT_ID: "project",
  MULTICA_AGENT_ID: "agent",
  SLACK_USER_TOKEN: "test",
  SLACK_REACTION_NAME: "eyes", // Legacy setting must not enable Relay-owned reactions.
  KV_REST_API_URL: "https://kv.test",
  KV_REST_API_TOKEN: "test",
  QSTASH_TOKEN: "test",
  QSTASH_CURRENT_SIGNING_KEY: "test",
  QSTASH_NEXT_SIGNING_KEY: "test",
  RELAY_CONSUMER_URL: "https://relay.test/api/queue/consume",
};
function request(event: unknown, teamId = "T1"): Request {
  const body = JSON.stringify({
      type: "event_callback",
      team_id: teamId,
      event,
    }),
    ts = String(Math.floor(Date.now() / 1000));
  return new Request("https://relay.test/api/slack/events", {
    method: "POST",
    headers: {
      "x-slack-request-timestamp": ts,
      "x-slack-signature":
        "v0=" +
        createHmac("sha256", "test")
          .update("v0:" + ts + ":" + body)
          .digest("hex"),
    },
    body,
  });
}
const event = {
  type: "message",
  channel: "C1",
  user: "U2",
  ts: "100.000001",
  text: "<@U1> test",
};
const releaseEnv = {
  ...env,
  SLACK_ALLOWED_CHANNEL_IDS: "all",
  SLACK_RELEASE_APPROVAL_CHANNEL_ID: "C08HV4GTJ2D",
  SLACK_RELEASE_APPROVAL_APP_ID: "A080YA0KTJ9",
  SLACK_RELEASE_APPROVAL_BOT_ID: "B081PVALKC0",
};
const releaseText = `:rotating_light: *RELEASE APPROVAL REQUIRED*
\`\`\`
║  VERSION  v1.0.117
║  STATUS   WAITING FOR APPROVAL
\`\`\`
• *版本 PR：* <https://github.com/MoeGolibrary/moego-finance-kit/pull/354|#354 chore(ci): prepare v1.0.117>
• *本次包含的业务 PR（1 个）：* <https://github.com/MoeGolibrary/moego-finance-kit/pull/353|#353>`;
const releaseEvent = {
  type: "message",
  channel: "C08HV4GTJ2D",
  user: "U081137G64T",
  bot_id: "B081PVALKC0",
  app_id: "A080YA0KTJ9",
  ts: "1789637508.526609",
  text: releaseText,
};
afterEach(() => vi.restoreAllMocks());
describe("owner group-only mention gate", () => {
  const groupEnv = { ...env, SLACK_TARGET_USER_IDS: "U1,U3", SLACK_TARGET_SUBTEAM_IDS: "S1" };
  const groupText = "<https://github.com/MoeGolibrary/moego-bff/pull/1750|PR>\n<!subteam^S1> review";

  it.each([
    groupText,
    "<!subteam^S1> test review",
    "testing <!subteam^S1> review",
    "testcase <!subteam^S1> review",
    "[test]review <!subteam^S1>",
    "test中文 <!subteam^S1|fintech-front-end> review",
    "> test <!subteam^S1> review",
    "<@U3> <!subteam^S1> review",
    "test <!subteam^S1> review",
    "[test] <!subteam^S1> review",
    "<!subteam^S1> 取消",
  ])("ignores the owner's group mention without directly mentioning self: %s", async (text) => {
    const fetcher = vi.fn<typeof fetch>();
    const response = await acceptSlack(request({ ...event, user: "U1", text }), groupEnv, fetcher);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ action: "ignored", reason: "self_group_ignored" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["U1", "<@U1> review"],
    ["U1", "test <@U1> review"],
    ["U1", "<@U1> <!subteam^S1> review"],
    ["U1", "<!subteam^S1> <@U1|rica> review"],
    ["U1", "test <@U1> <!subteam^S1> review"],
    ["U2", groupText],
    ["U3", groupText],
    ["U2", "test <!subteam^S1> review"],
  ])("keeps permitted requests from %s: %s", async (user, text) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "msg" }));
    const response = await acceptSlack(request({ ...event, user, text }), groupEnv, fetcher);
    expect(await response.json()).toEqual({ action: "accepted", queueMessageId: "msg" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toMatchObject({ operation: "dispatch", senderUserId: user });
  });

  it.each([
    [undefined, groupText],
    ["dispatch", "test <!subteam^S1> review"],
  ])("rechecks already queued owner group requests (%s): %s", async (operation, text) => {
    const fetcher = vi.fn<typeof fetch>();
    const response = await consumeQueue(new Request(env.RELAY_CONSUMER_URL, {
      method: "POST",
      body: JSON.stringify({
        teamId: "T1", channelId: "C1", senderUserId: "U1", messageTs: "100.000002", threadTs: event.ts,
        text, mention: { type: "subteam", id: "S1" }, operation,
      }),
    }), groupEnv, fetcher);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ action: "ignored", reason: "self_group_ignored" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps direct self cancellation usable without a group mention", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "cancel" }));
    const response = await acceptSlack(request({ ...event, user: "U1", text: "<@U1> 取消", thread_ts: event.ts }), groupEnv, fetcher);
    expect(await response.json()).toEqual({ action: "accepted", queueMessageId: "cancel" });
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toMatchObject({ operation: "cancel" });
  });
});
describe("durable admission", () => {
  it.each(["invalid_event","invalid_thread_state","ambiguous_issue_mapping","invalid_issue_scope",
    "relay_payload_too_large","task_presentation_too_large","comment_lookup_limit"])("acknowledges permanent consumer rejection %s",async(code)=>{
    const response=consumerFailure(code);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({action:"rejected",error:code,retryable:false});
  });
  it("keeps transient consumer failures retryable",async()=>{
    expect(consumerFailure("timeout").status).toBe(503);
  });
  it("acknowledges a signed but invalid queued event without retrying",async()=>{
    const response=await consumeQueue(new Request(env.RELAY_CONSUMER_URL,{method:"POST",body:"{}"}),env,vi.fn<typeof fetch>());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({action:"rejected",error:"invalid_event",retryable:false});
  });
  it("only publishes to queue before acknowledging", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ messageId: "msg" }));
    const response = await acceptSlack(request(event), env, fetcher);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      action: "accepted",
      queueMessageId: "msg",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]![0])).toContain(
      "/v2/publish/https://relay.test/api/queue/consume",
    );
  });
  it("projects attachment metadata before publishing to QStash and hashes log identity", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "msg" }));
    const files=[{id:"F1",name:"photo.png",mimetype:"image/png",size:12,
      url_private:"https://private.test/file",thumb_360:"https://private.test/thumb",shares:{private:{}}},
      ...Array.from({length:5},(_,i)=>({id:`F${i+2}`,name:`${i+2}.png`,mimetype:"image/png"}))];
    await acceptSlack(request({...event,files}),env,fetcher);
    const queued=JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
    expect(queued.files).toHaveLength(5);expect(queued.files[0]).toEqual({id:"F1",name:"photo.png",mime:"image/png",size:12,contentStatus:"not_loaded"});
    expect(queued.filesTruncated).toBe(true);
    expect(JSON.stringify(queued)).not.toContain("private.test");
    expect(JSON.stringify(info.mock.calls)).not.toContain(event.text);
  });
  it("queues a trusted release candidate without requiring a target mention", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ messageId: "release-msg" }));
    const response = await acceptSlack(
      request(releaseEvent),
      releaseEnv,
      fetcher,
    );
    expect(await response.json()).toEqual({
      action: "accepted",
      queueMessageId: "release-msg",
    });
    const queued = JSON.parse(String(fetcher.mock.calls[0]![1]!.body));
    expect(queued).toEqual({
      routeId: "review",
      routeTarget: expect.stringMatching(/^[a-f0-9]{64}$/u),
      taskType: "release_approval",
      teamId: "T1",
      channelId: "C08HV4GTJ2D",
      messageTs: "1789637508.526609",
      threadTs: "1789637508.526609",
      senderUserId: "U081137G64T",
      text: releaseText,
      operation: "dispatch",
      releaseApproval: {
        version: "v1.0.117",
        prUrl: "https://github.com/MoeGolibrary/moego-finance-kit/pull/354",
        sourceAppId: "A080YA0KTJ9",
        sourceBotId: "B081PVALKC0",
      },
    });
  });
  it.each([
    ["ordinary bot message", { text: "release completed" }],
    ["wrong app", { app_id: "A_OTHER" }],
    ["wrong bot", { bot_id: "B_OTHER" }],
    ["wrong channel", { channel: "C_OTHER" }],
    ["thread reply", { thread_ts: releaseEvent.ts }],
  ])("does not queue a release lookalike: %s", async (_name, change) => {
    const fetcher = vi.fn<typeof fetch>();
    const response = await acceptSlack(
      request({ ...releaseEvent, ...change }),
      releaseEnv,
      fetcher,
    );
    expect(await response.json()).toMatchObject({ action: "ignored" });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([
    { channel: "C2" },
    { user: undefined },
    { text: "ordinary", thread_ts: "1.000001" },
    { bot_id: "B1" },
    { subtype: "message_changed" },
  ])("no queue side effects for %j", async (change) => {
    const fetcher = vi.fn<typeof fetch>();
    await acceptSlack(request({ ...event, ...change }), env, fetcher);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects another Slack team", async () => {
    const f = vi.fn<typeof fetch>();
    await acceptSlack(request(event, "T2"), env, f);
    expect(f).not.toHaveBeenCalled();
  });
  it("accepts all as an explicit channel allowlist", async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ messageId: "msg" }));
    const response = await acceptSlack(
      request({ ...event, channel: "C2" }),
      { ...env, SLACK_ALLOWED_CHANNEL_IDS: "all" },
      f,
    );
    expect(response.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, "", ", ,"])(
    "fails closed for a missing or empty channel allowlist %s",
    async (value) => {
      const f = vi.fn<typeof fetch>();
      const candidate = { ...env, SLACK_ALLOWED_CHANNEL_IDS: value };
      expect((await acceptSlack(request(event), candidate, f)).status).toBe(500);
      expect(f).not.toHaveBeenCalled();
    },
  );
  it("blocks a channel even when the allowlist is all", async () => {
    const f = vi.fn<typeof fetch>();
    const response = await acceptSlack(
      request({ ...event, channel: "C2" }),
      {
        ...env,
        SLACK_ALLOWED_CHANNEL_IDS: "all",
        SLACK_BLOCKED_CHANNEL_IDS: "C2",
      },
      f,
    );
    expect(await response.json()).toEqual({
      action: "ignored",
      reason: "not_allowed",
    });
    expect(f).not.toHaveBeenCalled();
  });
  it("applies sender policy", async () => {
    const f = vi.fn<typeof fetch>();
    await acceptSlack(
      request(event),
      { ...env, SLACK_ALLOWED_SENDER_IDS: "U3" },
      f,
    );
    expect(f).not.toHaveBeenCalled();
  });
  it("blocks a sender even when the sender allowlist is all", async () => {
    const f = vi.fn<typeof fetch>();
    const response = await acceptSlack(
      request(event),
      {
        ...env,
        SLACK_ALLOWED_SENDER_IDS: "all",
        SLACK_BLOCKED_SENDER_IDS: "U2",
      },
      f,
    );
    expect(await response.json()).toEqual({
      action: "ignored",
      reason: "not_allowed",
    });
    expect(f).not.toHaveBeenCalled();
  });
  it("keeps Slack retry ownership when queue publish fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = vi.fn<typeof fetch>().mockRejectedValue(new Error("secret body"));
    const response = await acceptSlack(request(event), env, f);
    expect(response.status).toBe(503);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(
      "secret body",
    );
  });
  it("rejects invalid signature before network", async () => {
    const f = vi.fn<typeof fetch>();
    expect(
      (
        await acceptSlack(
          new Request("https://relay.test", { method: "POST", body: "{}" }),
          env,
          f,
        )
      ).status,
    ).toBe(401);
    expect(f).not.toHaveBeenCalled();
  });
  it("rechecks channel policy for queued messages", async () => {
    const f = vi.fn<typeof fetch>();
    const queued = {
      teamId: "T1",
      channelId: "C2",
      senderUserId: "U2",
      messageTs: "1.000001",
      threadTs: "1.000001",
      text: "<@U1> test",
      mention: { type: "user", id: "U1" },
    };
    const response = await consumeQueue(
      new Request(env.RELAY_CONSUMER_URL, {
        method: "POST",
        body: JSON.stringify(queued),
      }),
      env,
      f,
    );
    expect(await response.json()).toEqual({
      action: "ignored",
      reason: "policy_changed",
    });
    expect(f).not.toHaveBeenCalled();
  });
  it.each([
    ["source app", { sourceAppId: "A0OTHER" }],
    ["source bot", { sourceBotId: "B0OTHER" }],
  ])("rejects a queued release payload with stale %s policy", async (_name, releaseChange) => {
    const fetcher = vi.fn<typeof fetch>();
    const response = await consumeQueue(
      new Request(releaseEnv.RELAY_CONSUMER_URL, {
        method: "POST",
        body: JSON.stringify({
          taskType: "release_approval",
          teamId: "T1",
          channelId: releaseEvent.channel,
          senderUserId: releaseEvent.user,
          messageTs: releaseEvent.ts,
          threadTs: releaseEvent.ts,
          text: releaseText,
          operation: "dispatch",
          releaseApproval: {
            version: "v1.0.117",
            prUrl:
              "https://github.com/MoeGolibrary/moego-finance-kit/pull/354",
            sourceAppId: releaseEvent.app_id,
            sourceBotId: releaseEvent.bot_id,
            ...releaseChange,
          },
        }),
      }),
      releaseEnv,
      fetcher,
    );
    expect(await response.json()).toEqual({
      action: "ignored",
      reason: "policy_changed",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("creates a Multica task from a valid queued release payload", async () => {
    const kv = new Map<string, string>();
    let description = "";
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === releaseEnv.KV_REST_API_URL) {
        const [command, key, value, mode] = JSON.parse(
          String(init?.body),
        ) as string[];
        if (command === "GET")
          return Response.json({ result: kv.get(key!) ?? null });
        if (command === "SET") {
          if (mode === "NX" && kv.has(key!))
            return Response.json({ result: null });
          kv.set(key!, value!);
          return Response.json({ result: "OK" });
        }
        if (command === "EVAL") return Response.json({ result: 1 });
      }
      if (url === "https://multica.test/api/agents/agent")
        return Response.json({
          id: "agent",
          workspace_id: "ws",
          model: "gpt-6-astra",
          service_tier: "default",
        });
      if (url.includes("/api/issues/search?")) return Response.json({ issues: [] });
      if (url.endsWith("/api/issues")) {
        description = JSON.parse(String(init?.body)).description;
        return Response.json({ id: "release-issue", title: "release" });
      }
      throw new Error(`unexpected endpoint ${url}`);
    };
    const payload = {
      taskType: "release_approval",
      teamId: "T1",
      channelId: releaseEvent.channel,
      senderUserId: releaseEvent.user,
      messageTs: releaseEvent.ts,
      threadTs: releaseEvent.ts,
      text: releaseText,
      operation: "dispatch",
      releaseApproval: {
        version: "v1.0.117",
        prUrl: "https://github.com/MoeGolibrary/moego-finance-kit/pull/354",
        sourceAppId: releaseEvent.app_id,
        sourceBotId: releaseEvent.bot_id,
      },
    };
    const response = await consumeQueue(
      new Request(releaseEnv.RELAY_CONSUMER_URL, {
        method: "POST",
        body: JSON.stringify(payload),
      }),
      releaseEnv,
      fetcher,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      action: "created",
      issueId: "release-issue",
    });
    const delivered = JSON.parse(
      description.match(/```json\n([\s\S]*?)\n```/)![1]!,
    );
    expect(delivered.eventPayload).toMatchObject(payload);
    expect(delivered.eventPayload).not.toHaveProperty("mention");
  });

  it("fetches configuration in the consumer and delivers a separate trusted reply context", async () => {
    const kv = new Map<string, string>();
    const agentUrls: string[] = [];
    const slackReactionCalls: string[] = [];
    let description = "";
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === env.KV_REST_API_URL) {
        const [command, key, value, mode] = JSON.parse(String(init?.body)) as string[];
        if (command === "GET") return Response.json({ result: kv.get(key!) ?? null });
        if (command === "SET") {
          if (mode === "NX" && kv.has(key!)) return Response.json({ result: null });
          kv.set(key!, value!);
          return Response.json({ result: "OK" });
        }
        if (command === "EVAL") return Response.json({ result: 1 });
      }
      if (url === "https://multica.test/api/agents/agent") {
        agentUrls.push(url);
        return Response.json({ id: "agent", workspace_id: "ws", model: "gpt-6-astra", service_tier: "default" });
      }
      if (url.includes("/api/issues/search?")) return Response.json({ issues: [] });
      if (url.endsWith("/api/issues")) {
        const body = JSON.parse(String(init?.body));
        description = body.description;
        return Response.json({ id: "issue", title: body.title });
      }
      if (url === "https://slack.com/api/reactions.add") {
        slackReactionCalls.push(String(init?.body));
        return Response.json({ ok: true });
      }
      throw new Error("unexpected endpoint");
    };
    const response = await consumeQueue(new Request(env.RELAY_CONSUMER_URL, {
      method: "POST",
      body: JSON.stringify({
        teamId: "T1", channelId: "C1", senderUserId: "U2", messageTs: "100.000001", threadTs: "100.000001",
        text: "<@U1> test", mention: { type: "user", id: "U1" },
        replyContext: { model: "spoofed", serviceTier: "priority" },
      }),
    }), env, fetcher);
    expect(response.status).toBe(200);
    expect(agentUrls).toHaveLength(1);
    const delivered = JSON.parse(description.match(/```json\n([\s\S]*?)\n```/)![1]!);
    expect(delivered.replyContext).toMatchObject({ type: "slack_reply_context", source: "agent_config", status: "available", model: "gpt-6-astra", serviceTier: "default" });
    expect(delivered.eventPayload).not.toHaveProperty("replyContext");
    expect(description).not.toContain("spoofed");
    expect(slackReactionCalls).toEqual([]);
  });
});

describe("取消指令的事件路由", () => {
  it("授权取消入队并保存指令类型", async () => {
    const f = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "cancel-msg" }));
    const response = await acceptSlack(request({ ...event, user: "U1", text: "<@U1> CANCEL", thread_ts: event.ts }), env, f);
    expect(response.status).toBe(200);
    expect(JSON.parse(String(f.mock.calls[0]![1]!.body))).toMatchObject({ operation: "cancel", senderUserId: "U1" });
  });
  it("非目标用户的取消指令不会入队或作为新任务处理", async () => {
    const f = vi.fn<typeof fetch>();
    const response = await acceptSlack(request({ ...event, text: "<@U1> 取消" }), env, f);
    expect(await response.json()).toEqual({ action: "ignored", reason: "cancel_not_allowed" });
    expect(f).not.toHaveBeenCalled();
  });
  it("自定义关键词替换默认值，普通讨论仍入队为 dispatch", async () => {
    for (const [text, operation] of [["<@U1> stop", "cancel"], ["<@U1> cancel", "dispatch"], ["<@U1> 帮我取消", "dispatch"]]) {
      const f = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "msg" }));
      await acceptSlack(request({ ...event, user: "U1", text }), { ...env, SLACK_CANCEL_KEYWORDS: "stop,停止" }, f);
      expect(JSON.parse(String(f.mock.calls[0]![1]!.body)).operation).toBe(operation);
    }
  });
  it("消费时重新核对取消身份，不能借队列绕过权限", async () => {
    const f = vi.fn<typeof fetch>();
    const response = await consumeQueue(new Request(env.RELAY_CONSUMER_URL, { method: "POST", body: JSON.stringify({
      teamId: "T1", channelId: "C1", senderUserId: "U2", messageTs: "102.000001", threadTs: "100.000001",
      text: "<@U1> cancel", mention: { type: "user", id: "U1" }, operation: "cancel",
    }) }), env, f);
    expect(await response.json()).toEqual({ action: "ignored", reason: "cancel_not_allowed" });
    expect(f).not.toHaveBeenCalled();
  });
  it.each([
    ["cancel", "<@U1>", "user", "U1"],
    [undefined, "<@U1>", "user", "U1"],
    ["cancel", "<!subteam^S1>", "subteam", "S1"],
    [undefined, "<!subteam^S1>", "subteam", "S1"],
  ])("消费取消 %s %s 不建卡、不加 reaction；已分类取消不随关键词变更变成任务", async (operation, mentionText, type, id) => {
    const calls: string[] = [];
    const kv = new Map<string, string>();
    const f: typeof fetch = async (input, init) => {
      const url = String(input); calls.push(url);
      if (url === env.KV_REST_API_URL) {
        const [command, key, value] = JSON.parse(String(init?.body));
        if (command === "GET") return Response.json({ result: kv.get(key) ?? null });
        if (command === "SET") { kv.set(key, value); return Response.json({ result: "OK" }); }
        if (command === "EVAL") return Response.json({ result: 1 });
      }
      if (url.includes("/api/issues/search?")) return Response.json({ issues: [] });
      throw new Error("不应调用建卡或 reaction 接口");
    };
    const response = await consumeQueue(new Request(env.RELAY_CONSUMER_URL, { method: "POST", body: JSON.stringify({
      teamId: "T1", channelId: "C1", senderUserId: "U1", messageTs: "102.000001", threadTs: "100.000001",
      text: `${mentionText} cancel`, mention: { type, id }, operation,
    }) }), { ...env, SLACK_TARGET_SUBTEAM_IDS: "S1", ...(operation ? { SLACK_CANCEL_KEYWORDS: "stop" } : {}) }, f);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(type === "subteam"
      ? { action: "ignored", reason: "self_group_ignored" }
      : { action: "ignored" });
    expect(calls.every((url) => url === env.KV_REST_API_URL || url.includes("/api/issues/search?"))).toBe(true);
  });
});

describe("Team configuration admission", () => {
  it("accepts a Team without the legacy agent variable", async () => {
    const { MULTICA_AGENT_ID: _legacy, ...base } = env;
    const f = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "m" }));
    expect((await acceptSlack(request(event), { ...base, MULTICA_ASSIGNEE_TYPE: "squad", MULTICA_ASSIGNEE_ID: "team" }, f)).status).toBe(200);
  });
  it.each([
    { MULTICA_ASSIGNEE_TYPE: "unknown", MULTICA_ASSIGNEE_ID: "team" },
    { MULTICA_ASSIGNEE_TYPE: "squad" },
    { MULTICA_ASSIGNEE_TYPE: "squad", MULTICA_ASSIGNEE_ID: "team", MULTICA_LEGACY_AGENT_ID: "agent", MULTICA_THREAD_SCOPE_ID: "wrong" },
  ])("rejects invalid Team configuration %j", async (extra) => {
    const f = vi.fn<typeof fetch>();
    expect((await acceptSlack(request(event), { ...env, ...extra }, f)).status).toBe(500);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("Bot PR Review 准入与防循环护栏", () => {
  const prText = "<@U1> 帮忙 review 下 https://github.com/MoeGolibrary/Boarding_Desktop/pull/7353";
  const multiRouteEnv = {
    ...env,
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_BUG_BOT_USER_ID: "UBUG",
    MULTICA_BUG_WORKSPACE_ID: "bug-ws",
    MULTICA_BUG_PROJECT_ID: "bug-proj",
    MULTICA_BUG_AGENT_ID: "bug-agent",
    SLACK_PROGRESS_BOT_USER_ID: "UPROG",
    SLACK_PROGRESS_SIGNING_SECRET: "prog-secret",
    SLACK_PROGRESS_CHANNEL_ID: "C1",
    MULTICA_PROGRESS_WORKSPACE_ID: "prog-ws",
    MULTICA_PROGRESS_PROJECT_ID: "prog-proj",
    MULTICA_PROGRESS_AGENT_ID: "prog-agent",
  };

  it("默认 fail-closed 拦截未加白现代 Slack App Bot（含 RIntern），配置独立组员代理白名单后自动放行所有组员的个人 Agent 且不影响真人全员发单", async () => {
    // 1. 默认配置下（未配组员代理白名单），RIntern review-forward 和未加白 bot 一律拦截
    const defaultFetch = vi.fn<typeof fetch>();
    const rinternRes = await acceptSlack(
      request({ ...event, user: "U0CCM7FH1FH", bot_id: "B0CCM7FGH6K", app_id: "A0RINTERN1", text: prText }),
      env,
      defaultFetch,
    );
    expect(await rinternRes.json()).toEqual({ action: "ignored", reason: "bot_not_allowed" });
    expect(defaultFetch).not.toHaveBeenCalled();

    // 2. 配置独立组员白名单 SLACK_USER_PROXY_ALLOWED_SENDER_IDS（保持 SLACK_ALLOWED_SENDER_IDS=all 不影响真人）
    const memberProxyEnv = {
      ...multiRouteEnv,
      SLACK_ALLOWED_SENDER_IDS: "all",
      SLACK_USER_PROXY_ALLOWED_SENDER_IDS: "U2,U3",
    };
    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "bot-proxy-msg" }));
    const okRes = await acceptSlack(
      request({ ...event, user: "U2", bot_id: "BANYCOLLEAGUEAPP1", app_id: "AANYAPP1", text: prText }),
      memberProxyEnv,
      okFetch,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ action: "accepted", queueMessageId: "bot-proxy-msg" });
    expect(JSON.parse(String(okFetch.mock.calls[0]![1]!.body))).toMatchObject({
      routeId: "review",
      senderType: "bot",
      senderUserId: "U2",
      sourceBotId: "BANYCOLLEAGUEAPP1",
      sourceAppId: "AANYAPP1",
      operation: "dispatch",
    });

    // 3. 同一份配置下，RIntern（不在组员白名单中）仍被拦截，而公司其他部门真人（U99）发消息仍正常放行
    const blockedRinternFetch = vi.fn<typeof fetch>();
    const blockedRinternRes = await acceptSlack(
      request({ ...event, user: "U0CCM7FH1FH", bot_id: "B0CCM7FGH6K", app_id: "A0RINTERN1", text: prText }),
      memberProxyEnv,
      blockedRinternFetch,
    );
    expect(await blockedRinternRes.json()).toEqual({ action: "ignored", reason: "bot_not_allowed" });
    expect(blockedRinternFetch).not.toHaveBeenCalled();

    const otherHumanFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "other-human" }));
    const otherHumanRes = await acceptSlack(
      request({ ...event, user: "U99", text: prText }),
      memberProxyEnv,
      otherHumanFetch,
    );
    expect(await otherHumanRes.json()).toEqual({ action: "accepted", queueMessageId: "other-human" });

    // 4. 紧急总开关 SLACK_ALLOW_USER_PROXY_BOTS=false 可一键暂停组员代理机器人
    const killFetch = vi.fn<typeof fetch>();
    const killRes = await acceptSlack(
      request({ ...event, user: "U2", bot_id: "BANYCOLLEAGUEAPP1", app_id: "AANYAPP1", text: prText }),
      { ...memberProxyEnv, SLACK_ALLOW_USER_PROXY_BOTS: "false" },
      killFetch,
    );
    expect(await killRes.json()).toEqual({ action: "ignored", reason: "bot_not_allowed" });
    expect(killFetch).not.toHaveBeenCalled();
  });

  it("拒绝 owner 代理、黑名单 bot/app/sender、releaseApproval 机器人、无 PR URL、机器人汇报、非标准 ID（返回 200 防重试）", async () => {
    const allowedEnv = {
      ...releaseEnv,
      SLACK_ALLOWED_CHANNEL_IDS: "C1",
      SLACK_ALLOWED_BOT_IDS: "BCOLLEAGUE1,BSELF1,BBLOCKED1,B081PVALKC0",
      SLACK_ALLOWED_APP_IDS: "ABLOCKED1",
    };
    const cases: Array<[string, Record<string, unknown>, Record<string, string>?]> = [
      ["owner 自己代理机器人", { user: "U1", bot_id: "BSELF1", text: prText }],
      ["黑名单 bot_id 优先于白名单", { user: "U2", bot_id: "BBLOCKED1", text: prText }, { SLACK_BLOCKED_BOT_IDS: "BBLOCKED1" }],
      ["黑名单 app_id 优先于白名单", { user: undefined, subtype: "bot_message", app_id: "ABLOCKED1", text: prText }, { SLACK_BLOCKED_APP_IDS: "ABLOCKED1" }],
      ["黑名单 sender", { user: "U2", bot_id: "BCOLLEAGUE1", text: prText }, { SLACK_BLOCKED_SENDER_IDS: "U2" }],
      ["release_approval 机器人变体/线程回复", { user: "U081137G64T", bot_id: "B081PVALKC0", app_id: "A080YA0KTJ9", thread_ts: "99.000001", text: prText }],
      ["不含 PR URL 的机器人消息", { user: "U2", bot_id: "BCOLLEAGUE1", text: "<@U1> 请看一下" }],
      [":robot_face: 汇报消息", { user: "U2", bot_id: "BCOLLEAGUE1", text: `:robot_face: ${prText}` }],
      ["Unicode 🤖 汇报消息", { user: "U2", bot_id: "BCOLLEAGUE1", text: `<@U1> 🤖 ${prText}` }],
      ["未加白的纯系统 App bot", { user: undefined, subtype: "bot_message", bot_id: "BSYS1", app_id: "ASYS1", text: prText }],
      ["缺少 bot_id/app_id 的 bot_message", { user: undefined, subtype: "bot_message", text: prText }],
      ["非标准 bot_id 返回 200 ignored 而非 400", { user: "U2", bot_id: "bad_bot_id", text: prText }],
    ];
    for (const [_label, override, extraEnv] of cases) {
      const fetcher = vi.fn<typeof fetch>();
      const res = await acceptSlack(request({ ...event, ...override }), { ...allowedEnv, ...extraEnv }, fetcher);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ action: "ignored", reason: "bot_not_allowed" });
      expect(fetcher).not.toHaveBeenCalled();
    }
  });

  it("严格隔离 bug / progress 路由、自家 bot、DM 频道与 message_changed", async () => {
    const ignoredCases: Array<[string, Record<string, unknown>, Record<string, string>?]> = [
      ["自家 BugBot", { user: "UBUG", bot_id: "BBUG1", text: prText }],
      ["自家 ProgressBot", { user: "UPROG", bot_id: "BPROG1", text: prText }],
      ["@BugBot 的机器人消息", { user: "U2", bot_id: "BCOLLEAGUE1", text: "<@UBUG> 修 bug https://github.com/a/b/pull/1" }],
      ["同时 @BugBot 和 @U1 不串线到 review", { user: "U2", bot_id: "BCOLLEAGUE1", text: `<@UBUG> ${prText}` }],
      ["DM 频道即便是 allowAllChannels", { channel: "D123456", user: "U2", bot_id: "BCOLLEAGUE1", text: prText }, { SLACK_ALLOWED_CHANNEL_IDS: "all" }],
      ["机器人编辑消息 message_changed", { subtype: "message_changed", user: "U2", bot_id: "BCOLLEAGUE1", text: prText }],
    ];
    for (const [_label, override, extraEnv] of ignoredCases) {
      const fetcher = vi.fn<typeof fetch>();
      const res = await acceptSlack(request({ ...event, ...override }), { ...multiRouteEnv, ...extraEnv }, fetcher);
      expect(await res.json()).toEqual({ action: "ignored" });
      expect(fetcher).not.toHaveBeenCalled();
    }
    // progress endpoint must never accept bot messages
    const progressBody = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event: { type: "app_mention", channel: "C1", user: "U2", bot_id: "BCOLLEAGUE1", ts: "100.000001", text: `<@UPROG> ${prText}` },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const progReq = new Request("https://relay.test/api/slack/progress", {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": ts,
        "x-slack-signature": "v0=" + createHmac("sha256", "prog-secret").update(`v0:${ts}:${progressBody}`).digest("hex"),
      },
      body: progressBody,
    });
    const progFetch = vi.fn<typeof fetch>();
    const progRes = await acceptSlack(progReq, multiRouteEnv, progFetch, "progress");
    expect(await progRes.json()).toEqual({ action: "ignored" });
    expect(progFetch).not.toHaveBeenCalled();
  });

  it("放行白名单纯系统 App/Webhook bot（无 user 且未配 bug/progress 路由），消费时建卡保留 bot 来源信息", async () => {
    const botEnv = { ...env, SLACK_ALLOWED_BOT_IDS: "BOPC1" };
    const enqueueFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "bot-app-msg" }));
    const res = await acceptSlack(
      request({ ...event, user: undefined, subtype: "bot_message", bot_id: "BOPC1", app_id: "AOPC1", text: prText }),
      botEnv,
      enqueueFetch,
    );
    expect(res.status).toBe(200);
    const queued = JSON.parse(String(enqueueFetch.mock.calls[0]![1]!.body));
    expect(queued).toMatchObject({ routeId: "review", senderType: "bot", sourceBotId: "BOPC1", sourceAppId: "AOPC1", operation: "dispatch" });
    expect(queued.senderUserId).toBeUndefined();

    const kv = new Map<string, string>();
    let createdDescription = "";
    const consumeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === env.KV_REST_API_URL) {
        const [command, key, value] = JSON.parse(String(init?.body));
        if (command === "GET") return Response.json({ result: kv.get(key) ?? null });
        if (command === "SET") { kv.set(key, value); return Response.json({ result: "OK" }); }
        if (command === "EVAL") return Response.json({ result: 1 });
      }
      if (url.includes("/api/issues/search?")) return Response.json({ issues: [] });
      if (url.includes("/api/agents/")) return Response.json({ id: "agent", workspace_id: "ws", model: "gpt-6.1-terra", service_tier: "priority" });
      if (url.endsWith("/api/issues") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        createdDescription = body.description;
        return Response.json({ id: "bot-issue-1", title: body.title });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    const consumeRes = await consumeQueue(
      new Request(botEnv.RELAY_CONSUMER_URL, { method: "POST", body: JSON.stringify(queued) }),
      botEnv,
      consumeFetch,
    );
    expect(consumeRes.status).toBe(200);
    expect(await consumeRes.json()).toEqual({ action: "created", issueId: "bot-issue-1" });
    expect(createdDescription).toContain("触发来源：机器人（bot=BOPC1, app=AOPC1）");
    expect(createdDescription).toContain('"senderType": "bot"');
  });

  it("消费阶段重新校验 bot 黑名单/自家 bot，并永久拒绝伪造 bot cancel 或跨路由载荷", async () => {
    const f = vi.fn<typeof fetch>();
    const blockedRes = await consumeQueue(
      new Request(env.RELAY_CONSUMER_URL, {
        method: "POST",
        body: JSON.stringify({
          teamId: "T1", channelId: "C1", messageTs: "100.000001", threadTs: "100.000001",
          senderType: "bot", senderUserId: "U2", sourceBotId: "BLATERBLOCKED1",
          text: prText, mention: { type: "user", id: "U1" }, operation: "dispatch",
        }),
      }),
      { ...env, SLACK_BLOCKED_BOT_IDS: "BLATERBLOCKED1" },
      f,
    );
    expect(await blockedRes.json()).toEqual({ action: "ignored", reason: "policy_changed" });

    const ownBotRes = await consumeQueue(
      new Request(multiRouteEnv.RELAY_CONSUMER_URL, {
        method: "POST",
        body: JSON.stringify({
          teamId: "T1", channelId: "C1", messageTs: "100.000001", threadTs: "100.000001",
          senderType: "bot", senderUserId: "UPROG", sourceBotId: "BPROG1",
          text: prText, mention: { type: "user", id: "U1" }, operation: "dispatch",
        }),
      }),
      multiRouteEnv,
      f,
    );
    expect(await ownBotRes.json()).toEqual({ action: "ignored", reason: "policy_changed" });

    for (const forged of [
      {
        teamId: "T1", channelId: "C1", messageTs: "100.000001", threadTs: "100.000001",
        senderType: "bot", senderUserId: "U2", sourceBotId: "BCOLLEAGUE1",
        text: prText, mention: { type: "user", id: "U1" }, operation: "cancel",
      },
      {
        routeId: "bug", routeTarget: "a".repeat(64), taskType: "bug_resolver",
        teamId: "T1", channelId: "C1", messageTs: "100.000001", threadTs: "100.000001",
        senderType: "bot", senderUserId: "U2", sourceBotId: "BCOLLEAGUE1",
        text: prText, mention: { type: "user", id: "UBUG" }, operation: "dispatch",
      },
    ]) {
      const res = await consumeQueue(
        new Request(env.RELAY_CONSUMER_URL, { method: "POST", body: JSON.stringify(forged) }),
        multiRouteEnv,
        f,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ action: "rejected", error: "invalid_event", retryable: false });
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("仅在显式加白 bot_id/app_id 时允许 progressRoute bot（如 RIntern）进入 primary review，且严防 allowAllBots/黑名单/自环", async () => {
    const rinternForwardText =
      "https://github.com/MoeGolibrary/moego-mobile/pull/3122 · :robot_face: Bug Resolver <@U1> 请帮忙 Review，PTAL～";
    const rinternMsg = {
      ...event,
      user: "UPROG",
      bot_id: "BPROG1",
      app_id: "APROG1",
      text: rinternForwardText,
    };

    // 1. 即使配置 allowAllBots=all 或 userProxyAllowedSenderIds，未显式加白 bot_id/app_id 时仍拦截 progressRoute bot
    for (const extraEnv of [
      { SLACK_ALLOWED_BOT_IDS: "all" },
      { SLACK_ALLOWED_APP_IDS: "all" },
      { SLACK_USER_PROXY_ALLOWED_SENDER_IDS: "UPROG" },
    ]) {
      const f = vi.fn<typeof fetch>();
      const res = await acceptSlack(request(rinternMsg), { ...multiRouteEnv, ...extraEnv }, f);
      expect(await res.json()).toEqual({ action: "ignored" });
      expect(f).not.toHaveBeenCalled();
    }

    // 2. 显式加白 SLACK_ALLOWED_BOT_IDS=BPROG1 或 SLACK_ALLOWED_APP_IDS=APROG1 后，顶层含 PR URL 且非汇报前缀的 review 消息放行入队
    const okEnv = { ...multiRouteEnv, SLACK_ALLOWED_BOT_IDS: "BPROG1" };
    for (const allowEnv of [okEnv, { ...multiRouteEnv, SLACK_ALLOWED_APP_IDS: "APROG1" }]) {
      const okFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ messageId: "rintern-ok" }));
      const okRes = await acceptSlack(request(rinternMsg), allowEnv, okFetch);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ action: "accepted", queueMessageId: "rintern-ok" });
      expect(JSON.parse(String(okFetch.mock.calls[0]![1]!.body))).toMatchObject({
        routeId: "review",
        senderType: "bot",
        senderUserId: "UPROG",
        sourceBotId: "BPROG1",
        sourceAppId: "APROG1",
        operation: "dispatch",
      });
    }

    // 3. 线程内回执（如 ✅ 转发回执）、黑名单优先、汇报前缀、无 PR URL、@BugBot 均继续拦截防自环
    for (const [override, extraEnv, expected] of [
      [{ thread_ts: "99.000001", text: "✅ <@U1> 已将 <https://github.com/MoeGolibrary/moego-mobile/pull/3122|PR #3122> 转发" }, {}, { action: "ignored" }],
      [{}, { SLACK_BLOCKED_BOT_IDS: "BPROG1" }, { action: "ignored", reason: "bot_not_allowed" }],
      [{}, { SLACK_BLOCKED_APP_IDS: "APROG1" }, { action: "ignored", reason: "bot_not_allowed" }],
      [{}, { SLACK_BLOCKED_SENDER_IDS: "UPROG" }, { action: "ignored", reason: "bot_not_allowed" }],
      [{ text: ":robot_face: 已完成 https://github.com/MoeGolibrary/moego-mobile/pull/3122 <@U1>" }, {}, { action: "ignored", reason: "bot_not_allowed" }],
      [{ text: "<@U1> 普通进度通知无链接" }, {}, { action: "ignored", reason: "bot_not_allowed" }],
      [{ text: `<@UBUG> ${rinternForwardText}` }, {}, { action: "ignored" }],
    ] as const) {
      const f = vi.fn<typeof fetch>();
      const res = await acceptSlack(request({ ...rinternMsg, ...override }), { ...okEnv, ...extraEnv }, f);
      expect(await res.json()).toEqual(expected);
      expect(f).not.toHaveBeenCalled();
    }

    // 4. 即使已加白 SLACK_ALLOWED_BOT_IDS=BPROG1，progress 端点依然严禁自环，且消费端二次校验线程回复和策略变更
    const progBody = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event: { type: "app_mention", channel: "C1", user: "UPROG", bot_id: "BPROG1", app_id: "APROG1", ts: "100.000001", text: `<@UPROG> ${rinternForwardText}` },
    });
    const tsNow = String(Math.floor(Date.now() / 1000));
    const progReq = new Request("https://relay.test/api/slack/progress", {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": tsNow,
        "x-slack-signature": "v0=" + createHmac("sha256", "prog-secret").update(`v0:${tsNow}:${progBody}`).digest("hex"),
      },
      body: progBody,
    });
    const progFetch = vi.fn<typeof fetch>();
    expect(await (await acceptSlack(progReq, okEnv, progFetch, "progress")).json()).toEqual({ action: "ignored" });
    expect(progFetch).not.toHaveBeenCalled();

    for (const [queuedOverride, consumeEnv] of [
      [{ threadTs: "99.000001" }, okEnv],
      [{}, { ...multiRouteEnv, SLACK_ALLOWED_BOT_IDS: "all" }],
      [{}, { ...multiRouteEnv, SLACK_USER_PROXY_ALLOWED_SENDER_IDS: "UPROG" }],
    ] as const) {
      const consumeFetch = vi.fn<typeof fetch>();
      const cRes = await consumeQueue(
        new Request(okEnv.RELAY_CONSUMER_URL, {
          method: "POST",
          body: JSON.stringify({
            teamId: "T1", channelId: "C1", messageTs: "100.000001", threadTs: "100.000001",
            senderType: "bot", senderUserId: "UPROG", sourceBotId: "BPROG1", sourceAppId: "APROG1",
            text: rinternForwardText, mention: { type: "user", id: "U1" }, operation: "dispatch",
            ...queuedOverride,
          }),
        }),
        consumeEnv,
        consumeFetch,
      );
      expect(await cRes.json()).toEqual({ action: "ignored", reason: "policy_changed" });
      expect(consumeFetch).not.toHaveBeenCalled();
    }

    // 5. BugBot 即使被放进 SLACK_ALLOWED_BOT_IDS 也绝不放行
    const bugFetch = vi.fn<typeof fetch>();
    const bugRes = await acceptSlack(
      request({ ...event, user: "UBUG", bot_id: "BBUG1", text: prText }),
      { ...multiRouteEnv, SLACK_ALLOWED_BOT_IDS: "BBUG1" },
      bugFetch,
    );
    expect(await bugRes.json()).toEqual({ action: "ignored" });
    expect(bugFetch).not.toHaveBeenCalled();
  });
});
