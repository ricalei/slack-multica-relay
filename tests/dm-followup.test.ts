import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  DM_CARD_ACTION_PREFIX,
  DM_FOLLOWUP_ACTION_PREFIX,
  buildDmFollowupCard,
  extractIssueDescriptionSummary,
  extractLatestCommentSummary,
  handleDmFollowupPayload,
  loadDmFollowupRuntime,
  cleanFollowupTitle,
  dmFollowupThreadKey,
  lookupDmFollowupBinding,
  routeDmFollowupInteractivity,
} from "../src/dm-followup.js";
import { MemoryThreadStore } from "../src/thread-store.js";
import { routeSlackThreadEvent } from "../src/thread-router.js";
import { consumeQueue } from "../src/http.js";
import { readTaskMessage } from "../src/task-presentation.js";

const SIGNING_SECRET = "test-intern-signing-secret";
const WORKSPACE_ID = "3c28e34d-5112-4b7b-bba0-2a4ec4d61b04";
const PROJECT_ID = "76b3be44-d4c9-49bc-8ea6-93cee13fd4fd";
const ISSUE_UUID = "01a29caa-8c39-7559-9c4a-801c52c9795c";

function signedRequest(payload: unknown, secret = SIGNING_SECRET): Request {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = "v0=" + createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
  return new Request("https://relay.example/api/slack/interactivity", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": sig,
    },
    body,
  });
}

function basePayload(overrides: Record<string, unknown> = {}) {
  return {
    type: "block_actions",
    team: { id: "T01TEAM" },
    user: { id: "U07HARVIE" },
    channel: { id: "C0CF1GWLV5G" },
    message: { ts: "1797924798.388969", thread_ts: "1797906629.999729" },
    response_url: "https://hooks.slack.com/actions/T01TEAM/12345/abcdef",
    actions: [
      {
        type: "button",
        action_id: `${DM_FOLLOWUP_ACTION_PREFIX}:${ISSUE_UUID}`,
        value: JSON.stringify({ mid: ISSUE_UUID, id: "FIN-555" }),
      },
    ],
    ...overrides,
  };
}

function baseEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    SLACK_INTERN_SIGNING_SECRET: SIGNING_SECRET,
    SLACK_INTERN_BOT_TOKEN: "xoxb-fake-intern-token",
    SLACK_TEAM_ID: "T01TEAM",
    SLACK_PROGRESS_ALLOWED_SENDER_IDS: "U07HARVIE,U08KUROKO",
    SLACK_PROGRESS_CHANNEL_ID: "C0CF1GWLV5G",
    MULTICA_API_BASE_URL: "https://multica.devops.moego.dev",
    MULTICA_API_TOKEN: "multica-secret",
    MULTICA_PROGRESS_WORKSPACE_ID: WORKSPACE_ID,
    SENTRY_DUTY_MULTICA_PROJECT_ID: PROJECT_ID,
    ...overrides,
  };
}

describe("DM summaries", () => {
  it.each(["postgres", "postgresql", "mysql", "redis", "mongodb+srv", "custom.db-2"])(
    "drops a credential-bearing %s URI across description, comment and plain_summary", scheme => {
      const content = "连接 " + scheme + "://demo:example@db.invalid/path";
      expect(extractIssueDescriptionSummary("## 现象\n支付超时\n" + content)).toBe("支付超时");
      expect(extractLatestCommentSummary([{ content: "恢复正常" }, { content }])).toBe("恢复正常");
      expect(extractLatestCommentSummary([{ content: JSON.stringify({ plain_summary: content }) }])).toBe("");
    });
  it.each(["private_key", "private-key", "signingKey", "signing_key", "access-key", "ACCESS_KEY"])(
    "drops assigned %s even with short values", key => {
      expect(extractIssueDescriptionSummary("已核对\n" + key + "=abcd")).toBe("已核对");
      expect(extractLatestCommentSummary([{ content: "一句话结论：" + key + "：xyz" }])).toBe("");
    });
  it.each(["[1] 核账完成", "[2026-12-22] 已补齐流水", "/api/v1/orders/{orderId}/pay 已恢复"])(
    "retains ordinary prose %s amid unfenced JSON", content => {
      const mixed = ['[1]', '[1,2,3]', '[{"raw":1}]', '["hidden"]', '{', '"detail": "hidden"', '}',
        '"key": 42,', '},', content].join("\n");
      expect(extractIssueDescriptionSummary(mixed)).toBe(content);
      expect(extractLatestCommentSummary([{ content: mixed }])).toBe(content);
    });
  it("omits an empty quotation when summary normalizes to whitespace", () => {
    const opts = { multicaIssueId: ISSUE_UUID, title: "标题", identifier: "FIN-555", cardStatus: "following" as const };
    expect(buildDmFollowupCard({ ...opts, summary: " \n\t　 " })).toEqual(buildDmFollowupCard(opts));
  });
  it("selects the evidence paragraph and filters machine output before truncation", () => {
    const input = [
      "## 定位任务（Round 1）", "要求：读完整证据包", "## FinTech 避坑准则索引", "- 去读手册",
      "## 上游已核实事实摘要（Datadog + Redshift）", "<!-- ignored\ninternal -->",
      "```json", '{"token":"secret"}', "```", "- https://example.test/private",
      "{", '  "junk": 1', "}", "- **支付**  已完成，\n订单未更新。", "Authorization: Bearer example123",
      "## 其他", "不要摘录",
    ].join("\n");
    expect(extractIssueDescriptionSummary(input)).toBe("支付 已完成， 订单未更新。");
    expect(extractIssueDescriptionSummary("## 定位任务\n指令\n## FinTech 避坑准则索引\n规则")).toBe("");
    expect(extractIssueDescriptionSummary("前言\n### 告警现象\n退款写入失败")).toBe("退款写入失败");
    expect(extractIssueDescriptionSummary("**问题摘要**：账单重复")).toBe("账单重复");
    expect(extractIssueDescriptionSummary("现象：支付超时\nhttps://example.test")).toBe("支付超时");
    expect(Array.from(extractIssueDescriptionSummary("账".repeat(300)))).toHaveLength(180);
    expect(extractIssueDescriptionSummary("## 现象\n退款超时\n-----BEGIN PRIVATE KEY-----\nprivate-body\n-----END PRIVATE KEY-----\n已恢复"))
      .toBe("退款超时 已恢复");
    expect(extractIssueDescriptionSummary("## 现象\n```js\nthrow new Error()\n```\n【已核实】扣款超时\n- [原始证据](https://example.test?a=private)"))
      .not.toMatch(/throw|private/u);
  });
  it("prefers recent conclusions, plain summaries and human text over noise", () => {
    const rows = (...content: string[]) => content.map(value => ({ content: value }));
    expect(extractLatestCommentSummary(rows("旧进展", "## 一句话结论\n已修复重复扣费。", "收到", "",
      "<!-- relay -->", '```json\n{"foo":1}\n```', '{"foo":"bar"}'))).toBe("已修复重复扣费。");
    expect(extractLatestCommentSummary(rows("① 发生了什么：退款失败\n② 像不像产品 Bug：确认缺陷\n③ 需要你做什么：派修")))
      .toContain("退款失败");
    expect(extractLatestCommentSummary(rows("① 发生了什么：退款失败\n② 结论：已修复"))).toContain("已修复");
    expect(extractLatestCommentSummary(rows('```json\n{"plain_summary":{"what_happened":"已补齐流水","is_product_bug":"历史问题"},"extra":"do not copy"}\n```')))
      .toBe("已补齐流水 历史问题");
    expect(extractLatestCommentSummary(rows("plain_summary: 主单已确认到账"))).toBe("主单已确认到账");
    expect(extractLatestCommentSummary(rows("已核对到账", "password=bad", "正在排查中…"))).toBe("已核对到账");
    expect(extractLatestCommentSummary(rows("<!-- hidden -->", "```\nsecret\n```", "{}"))).toBe("");
    expect(Array.from(extractLatestCommentSummary(rows("测".repeat(500))))).toHaveLength(200);
    expect(extractLatestCommentSummary([
      { content: "已完成退款", created_at: "2026-12-22T12:00:00Z" },
      { content: "尚未退款", created_at: "2026-12-21T12:00:00Z" },
    ])).toBe("已完成退款");
    expect(extractLatestCommentSummary(rows("旧结论", '{"plain_summary":{"what_happened":"token=short"}}'))).toBe("旧结论");
  });
  it.each(["following", "thinking", "done", "archived"] as const)("keeps escaped text in %s without changing buttons", cardStatus => {
    const opts = { multicaIssueId: ISSUE_UUID, title: "标题", identifier: "FIN-555", cardStatus };
    const card = buildDmFollowupCard({ ...opts, summary: "正文 <@U1> & 进度" });
    expect(card.blocks[0].text).toMatchObject({ text: expect.stringContaining("标题\n> 正文 &lt;@U1&gt; &amp; 进度") });
    expect(card.blocks.slice(1)).toEqual(buildDmFollowupCard(opts).blocks.slice(1));
  });
});

describe("dm-followup interactivity", () => {
  it("falls through to next handler for non-dm-followup actions", async () => {
    const fallback = vi.fn(async () => Response.json({ passed: true }));
    const req = signedRequest(basePayload({
      actions: [{ type: "button", action_id: "fintech_review_forward:123", value: "{}" }],
    }));
    const res = await routeDmFollowupInteractivity(req, fallback, baseEnv());
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(await res.json()).toEqual({ passed: true });
  });

  it("rejects invalid Slack signature with 401", async () => {
    const req = signedRequest(basePayload(), "wrong-secret");
    const res = await routeDmFollowupInteractivity(req, async () => new Response("nope", { status: 404 }), baseEnv());
    expect(res.status).toBe(401);
  });

  it("opens minimal DM card, deduplicates repeat click, and supports multi-user peer collaboration", async () => {
    const store = new MemoryThreadStore();
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    let dmSeq = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url, body });

      if (url.endsWith(`/api/issues/${ISSUE_UUID}`)) {
        return Response.json({
          id: ISSUE_UUID,
          workspace_id: WORKSPACE_ID,
          project_id: PROJECT_ID,
          identifier: "FIN-555",
          title: "[Backend] BE-ORDER-O205055663-MISSING-ENTRY · O205055663 <@channel> 新PI成功110",
          description: "## 现象\n支付已成功，订单状态未更新",
          status: "in_review",
        });
      }
      if (url.endsWith("/conversations.open")) {
        const u = String(body?.users ?? "");
        return Response.json({ ok: true, channel: { id: u === "U07HARVIE" ? "D01HARVIE" : "D02KUROKO" } });
      }
      if (url.endsWith("/chat.postMessage")) {
        dmSeq += 1;
        return Response.json({ ok: true, ts: `179793500${dmSeq}.000100`, channel: body?.channel });
      }
      if (url.endsWith("/chat.postEphemeral")) {
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    // 1. Harvie clicks first
    const r1 = await routeDmFollowupInteractivity(
      signedRequest(basePayload({ user: { id: "U07HARVIE" } })),
      async () => new Response("fallback", { status: 404 }),
      baseEnv(),
      fakeFetch,
      store,
    );
    expect(r1.status).toBe(200);
    const dmPost1 = calls.find((c) => c.url.endsWith("/chat.postMessage"));
    expect(dmPost1?.body?.channel).toBe("D01HARVIE");
    const serialized1 = JSON.stringify(dmPost1?.body?.blocks ?? []);
    expect(serialized1).toContain("🔵 *正在跟进*  `FIN-555`");
    expect(serialized1).not.toContain("[Backend]");
    expect(serialized1).not.toContain("BE-ORDER-O205055663");
    expect(serialized1).not.toContain("<@channel>");
    expect(serialized1).toContain("&lt;@channel&gt;");
    // Upgraded card has Done & Archive buttons + divider
    expect(serialized1).toContain(`${DM_CARD_ACTION_PREFIX}:done`);
    expect(serialized1).toContain(`${DM_CARD_ACTION_PREFIX}:archive`);
    expect(serialized1).toContain('"type":"divider"');

    // Verify KV binding for Harvie's DM thread
    const binding1 = await lookupDmFollowupBinding(store, "T01TEAM", "D01HARVIE", "1797935001.000100", "U07HARVIE");
    expect(binding1?.multicaIssueId).toBe(ISSUE_UUID);
    expect(binding1?.identifier).toBe("FIN-555");
    expect(binding1?.summary).toBe("支付已成功，订单状态未更新");
    expect(serialized1).toContain(binding1!.summary);
    expect(calls.filter(c => c.url.includes("/api/issues/"))).toHaveLength(1);
    // Another user cannot read Harvie's DM binding
    expect(await lookupDmFollowupBinding(store, "T01TEAM", "D01HARVIE", "1797935001.000100", "U08KUROKO")).toBeUndefined();

    // 2. Harvie clicks again -> deduplicated, no second chat.postMessage
    const postCountBefore = calls.filter((c) => c.url.endsWith("/chat.postMessage")).length;
    const r2 = await routeDmFollowupInteractivity(
      signedRequest(basePayload({ user: { id: "U07HARVIE" } })),
      async () => new Response("fallback", { status: 404 }),
      baseEnv(),
      fakeFetch,
      store,
    );
    expect(r2.status).toBe(200);
    expect(calls.filter((c) => c.url.endsWith("/chat.postMessage")).length).toBe(postCountBefore);
    const eph2 = calls.filter((c) => c.url.endsWith("/chat.postEphemeral")).at(-1);
    expect(String(eph2?.body?.text)).toContain("已有");
    expect(String(eph2?.body?.text)).toContain("D01HARVIE");

    // 3. Kuroko clicks the same FIN-555 -> gets his own DM card mentioning Harvie is also following
    const r3 = await routeDmFollowupInteractivity(
      signedRequest(basePayload({ user: { id: "U08KUROKO" } })),
      async () => new Response("fallback", { status: 404 }),
      baseEnv(),
      fakeFetch,
      store,
    );
    expect(r3.status).toBe(200);
    const dmPost2 = calls.filter((c) => c.url.endsWith("/chat.postMessage")).at(-1);
    expect(dmPost2?.body?.channel).toBe("D02KUROKO");
    expect(JSON.stringify(dmPost2?.body?.blocks ?? [])).toContain("<@U07HARVIE>");
    const binding2 = await lookupDmFollowupBinding(store, "T01TEAM", "D02KUROKO", "1797935002.000100", "U08KUROKO");
    expect(binding2?.multicaIssueId).toBe(ISSUE_UUID);
  });

  it("blocks cross-project Multica issue IDOR and explains missing im:write scope cleanly", async () => {
    const store = new MemoryThreadStore();
    const notices: string[] = [];

    const idorFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      if (url.endsWith(`/api/issues/${ISSUE_UUID}`)) {
        return Response.json({
          id: ISSUE_UUID,
          workspace_id: WORKSPACE_ID,
          project_id: "other-project-id",
          identifier: "FIN-999",
          title: "Secret",
          status: "open",
        });
      }
      if (url.endsWith("/chat.postEphemeral")) {
        notices.push(String(body?.text ?? ""));
        return Response.json({ ok: true });
      }
      throw new Error(`should not call ${url}`);
    };

    const r1 = await routeDmFollowupInteractivity(
      signedRequest(basePayload()),
      async () => new Response("fallback", { status: 404 }),
      baseEnv(),
      idorFetch,
      store,
    );
    expect(r1.status).toBe(200);
    expect(notices[0]).toContain("无权访问");

    const missingScopeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      if (url.endsWith(`/api/issues/${ISSUE_UUID}`)) {
        return Response.json({
          id: ISSUE_UUID,
          workspace_id: WORKSPACE_ID,
          project_id: PROJECT_ID,
          identifier: "FIN-555",
          title: "Test",
          status: "in_review",
        });
      }
      if (url.endsWith("/conversations.open")) {
        return Response.json({ ok: false, error: "missing_scope" });
      }
      if (url.endsWith("/chat.postEphemeral")) {
        notices.push(String(body?.text ?? ""));
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected ${url}`);
    };
    const r2 = await routeDmFollowupInteractivity(
      signedRequest(basePayload()),
      async () => new Response("fallback", { status: 404 }),
      baseEnv({ SLACK_PROGRESS_ALLOWED_SENDER_IDS: "all" }),
      missingScopeFetch,
      store,
    );
    expect(r2.status).toBe(200);
    expect(notices[1]).toContain("im:write");
  });

  it("injects bound FIN-xxx followupContext when user replies under a DM followup card thread", async () => {
    const store = new MemoryThreadStore();
    await store.set(
      dmFollowupThreadKey("T01TEAM", "D01HARVIE", "1797935001.000100"),
      JSON.stringify({
        teamId: "T01TEAM",
        dmChannelId: "D01HARVIE",
        dmMessageTs: "1797935001.000100",
        clickerId: "U07HARVIE",
        multicaIssueId: ISSUE_UUID,
        identifier: "FIN-555",
        title: "O205055663 新PI成功110",
        status: "in_review",
        sourcePermalink: "https://moegoworkspace.slack.com/archives/C0CF1GWLV5G/p1797924798388969",
        createdAt: "2026-12-22T09:50:00.000Z",
      }),
      3600,
    );

    let createdDesc = "";
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/issues") && method === "GET") {
        return Response.json({ issues: [] });
      }
      if (url.endsWith("/api/issues") && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { description: string; title?: string };
        createdDesc = body.description;
        return Response.json({ id: "new-dm-chat-issue-1", title: body.title ?? "mock" });
      }
      if (url.includes("/users/me")) {
        return Response.json({ id: "me" });
      }
      return Response.json({});
    };

    const res = await routeSlackThreadEvent(
      {
        routeId: "progress",
        taskType: "progress_update",
        teamId: "T01TEAM",
        channelId: "D01HARVIE",
        threadTs: "1797935001.000100",
        messageTs: "1797935099.000200",
        senderUserId: "U07HARVIE",
        text: "帮我查下这单的支付流水",
        mention: { type: "user", id: "U0CCM7FH1FH" },
        operation: "dispatch",
      },
      {
        store,
        multicaApiBaseUrl: "https://multica.devops.moego.dev",
        multicaApiToken: "tok",
        multicaWorkspaceId: WORKSPACE_ID,
        multicaProjectId: PROJECT_ID,
        multicaAssigneeType: "agent",
        multicaAssigneeId: "d7feb72e-8a12-4464-a5a6-463ef0335dd7",
        multicaThreadScopeId: "progress:d7feb72e-8a12-4464-a5a6-463ef0335dd7",
      },
      fakeFetch,
    );

    expect(res.action).toBe("created");
    expect(createdDesc).toContain("## 绑定的主业务工单（私聊跟进卡）");
    expect(createdDesc).toContain(`[FIN-555](https://multica.devops.moego.dev/finance/issues/${ISSUE_UUID})`);
    expect(createdDesc).toContain('"followupContext"');
    expect(createdDesc).toContain(ISSUE_UUID);
  });

  it("enforces P1 hardening: fail-closed team/policy/blocked channel, top-level ephemeral without thread_ts, md escape, and best-effort followers", async () => {
    const store = new MemoryThreadStore();
    // P1-1a: missing SLACK_TEAM_ID returns 503 fail-closed
    const rNoTeam = await routeDmFollowupInteractivity(
      signedRequest(basePayload()),
      async () => new Response("fallback", { status: 404 }),
      baseEnv({ SLACK_TEAM_ID: "" }),
      fetch,
      store,
    );
    expect(rNoTeam.status).toBe(503);

    // P1-1b: explicit invalid DM_FOLLOWUP_ALLOWED_SENDER_IDS=none fails closed (never falls through to "all")
    const notices: Array<Record<string, unknown>> = [];
    const noticeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/chat.postEphemeral")) {
        notices.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected ${url}`);
    };
    await routeDmFollowupInteractivity(
      signedRequest(basePayload({ message: { ts: "1797924798.388969" } })),
      async () => new Response("fallback", { status: 404 }),
      baseEnv({ DM_FOLLOWUP_ALLOWED_SENDER_IDS: "none", SLACK_PROGRESS_ALLOWED_SENDER_IDS: "all" }),
      noticeFetch,
      store,
    );
    expect(String(notices[0]?.text)).toContain("白名单");
    // P1-4: top-level click omits thread_ts on chat.postEphemeral
    expect(notices[0]?.thread_ts).toBeUndefined();

    // P1-1c: SLACK_BLOCKED_CHANNEL_IDS rejects even when SLACK_PROGRESS_CHANNEL_ID=all
    await routeDmFollowupInteractivity(
      signedRequest(basePayload()),
      async () => new Response("fallback", { status: 404 }),
      baseEnv({ SLACK_PROGRESS_CHANNEL_ID: "all", SLACK_BLOCKED_CHANNEL_IDS: "C0CF1GWLV5G" }),
      noticeFetch,
      store,
    );
    expect(String(notices[1]?.text)).toContain("未开启");

    // P1-2: lookupDmFollowupBinding rejects missing senderUserId / non-string title / invalid permalink
    await store.set(
      dmFollowupThreadKey("T01TEAM", "D01HARVIE", "1797935001.000100"),
      JSON.stringify({
        teamId: "T01TEAM", dmChannelId: "D01HARVIE", dmMessageTs: "1797935001.000100",
        clickerId: "U07HARVIE", multicaIssueId: ISSUE_UUID, identifier: "FIN-555",
        title: "bad @agent [x](https://evil.test)\n```", sourcePermalink: "https://evil.test/x", createdAt: "now",
      }),
      3600,
    );
    expect(await lookupDmFollowupBinding(store, "T01TEAM", "D01HARVIE", "1797935001.000100")).toBeUndefined();
    const cleaned = await lookupDmFollowupBinding(store, "T01TEAM", "D01HARVIE", "1797935001.000100", "U07HARVIE");
    expect(cleaned?.sourcePermalink).toBeUndefined();

    // P1-5: when thread binding write fails, card receipt MUST NOT be persisted (no orphan receipt on retry)
    const failingStore = new MemoryThreadStore();
    const origSet = failingStore.set.bind(failingStore);
    failingStore.set = async (k, v, ttl) => {
      if (k.startsWith("dm_followup_thread:")) throw new Error("kv_down");
      return origSet(k, v, ttl);
    };
    const bindFailNotices: string[] = [];
    const bindFailFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      if (url.endsWith(`/api/issues/${ISSUE_UUID}`)) {
        return Response.json({ id: ISSUE_UUID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID, identifier: "FIN-555", title: "T", status: "open" });
      }
      if (url.endsWith("/conversations.open")) return Response.json({ ok: true, channel: { id: "D01HARVIE" } });
      if (url.endsWith("/chat.postMessage")) return Response.json({ ok: true, ts: "1797935999.000100", channel: "D01HARVIE" });
      if (url.endsWith("/chat.postEphemeral")) { bindFailNotices.push(String(body?.text ?? "")); return Response.json({ ok: true }); }
      throw new Error(`unexpected ${url}`);
    };
    await routeDmFollowupInteractivity(
      signedRequest(basePayload()),
      async () => new Response("fallback", { status: 404 }),
      baseEnv(),
      bindFailFetch,
      failingStore,
    );
    expect(bindFailNotices[0]).toContain("上下文绑定写入失败");
    expect(await failingStore.get(`dm_followup_card:U07HARVIE:${ISSUE_UUID}`)).toBeNull();
  });

  it("handles Done & Archive card actions, strips noisy titles, and triggers native thinking status on DM reply", async () => {
    expect(cleanFollowupTitle("[Backend] BE-ORDER-O205055663-MISSING-ENTRY · O205055663新PI成功110")).toBe("O205055663新PI成功110");
    const store = new MemoryThreadStore();
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const dmTs = "1797936100.000100";
    await store.set(
      dmFollowupThreadKey("T01TEAM", "D01HARVIE", dmTs),
      JSON.stringify({
        teamId: "T01TEAM", dmChannelId: "D01HARVIE", dmMessageTs: dmTs,
        clickerId: "U07HARVIE", multicaIssueId: ISSUE_UUID, identifier: "FIN-555",
        title: "[Backend] BE-ORDER-1 · 订单对账异常", summary: "已复核新订单", cardStatus: "following", createdAt: "2026-12-22T10:00:00Z",
      }),
      3600,
    );

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url, body });
      if (url.includes("/api/issues") && (init?.method ?? "GET") === "GET") return Response.json({ issues: [] });
      if (url.endsWith("/api/issues") && init?.method === "POST") return Response.json({ id: "dm-task-2", title: "t" });
      if (url.includes("/users/me")) return Response.json({ id: "me" });
      return Response.json({ ok: true });
    };

    // 1. User replies in DM card thread -> sets Slack thinking status & updates card to ⏳ 正在思考
    const routeRes = await routeSlackThreadEvent(
      {
        routeId: "progress", taskType: "progress_update",
        teamId: "T01TEAM", channelId: "D01HARVIE", threadTs: dmTs, messageTs: "1797936105.000200",
        senderUserId: "U07HARVIE", text: "帮我看下这单", mention: { type: "user", id: "U0CCM7FH1FH" }, operation: "dispatch",
      },
      {
        store, slackReactionToken: "xoxb-intern-test", slackBotUserId: "U0CCM7FH1FH",
        multicaApiBaseUrl: "https://multica.devops.moego.dev", multicaApiToken: "tok",
        multicaWorkspaceId: WORKSPACE_ID, multicaProjectId: PROJECT_ID,
        multicaAssigneeType: "agent", multicaAssigneeId: "d7feb72e-8a12-4464-a5a6-463ef0335dd7",
        multicaThreadScopeId: "progress:d7feb72e-8a12-4464-a5a6-463ef0335dd7",
      },
      fakeFetch,
    );
    expect(routeRes.action).toBe("created");
    const statusCall = calls.find((c) => c.url.endsWith("/assistant.threads.setStatus"));
    expect(String(statusCall?.body?.status)).toContain("FIN-555");
    const thinkingUpdate = calls.find((c) => c.url.endsWith("/chat.update"));
    expect(JSON.stringify(thinkingUpdate?.body?.blocks ?? [])).toContain("⏳ *正在思考*  `FIN-555`");
    expect(JSON.stringify(thinkingUpdate?.body?.blocks)).toContain("已复核新订单");

    // 2. Another user cannot click Done on Harvie's card
    calls.length = 0;
    const otherClick = signedRequest({
      type: "block_actions", team: { id: "T01TEAM" }, user: { id: "U08KUROKO" },
      channel: { id: "D01HARVIE" }, message: { ts: dmTs },
      actions: [{ type: "button", action_id: `${DM_CARD_ACTION_PREFIX}:done`, value: JSON.stringify({ mid: ISSUE_UUID }) }],
    });
    await routeDmFollowupInteractivity(otherClick, async () => new Response("nope", { status: 404 }), baseEnv(), fakeFetch, store);
    expect(calls.filter((c) => c.url.endsWith("/chat.update"))).toHaveLength(0);

    // 3. Harvie clicks Archive -> updates card to 📦 Archive, hides buttons, clears thinking status, and marks receipt closed
    const archiveClick = signedRequest({
      type: "block_actions", team: { id: "T01TEAM" }, user: { id: "U07HARVIE" },
      channel: { id: "D01HARVIE" }, message: { ts: dmTs },
      actions: [{ type: "button", action_id: `${DM_CARD_ACTION_PREFIX}:archive`, value: JSON.stringify({ mid: ISSUE_UUID }) }],
    });
    const archRes = await routeDmFollowupInteractivity(archiveClick, async () => new Response("nope", { status: 404 }), baseEnv(), fakeFetch, store);
    expect(archRes.status).toBe(200);
    const archUpdate = calls.find((c) => c.url.endsWith("/chat.update"));
    const archBlocks = JSON.stringify(archUpdate?.body?.blocks ?? []);
    expect(archBlocks).toContain("📦 *Archive*  `FIN-555`");
    expect(archBlocks).not.toContain('"type":"actions"');
    const clearStatus = calls.find((c) => c.url.endsWith("/assistant.threads.setStatus"));
    expect(clearStatus?.body?.status).toBe("");
    const updatedBinding = await lookupDmFollowupBinding(store, "T01TEAM", "D01HARVIE", dmTs, "U07HARVIE");
    expect(updatedBinding?.cardStatus).toBe("archived");
    expect(updatedBinding?.summary).toBe("已复核新订单");
    expect(archBlocks).toContain("已复核新订单");
  });
});

const queueUrl = "https://relay.example/api/queue/consume";
const signingKey = "test-queue-signature";
const queueEnv = baseEnv({
  SLACK_SIGNING_SECRET: "test", SLACK_TARGET_USER_IDS: "U1", SLACK_USER_TOKEN: "test",
  RELAY_OWNER_SLACK_USER_ID: "U1", SLACK_ALLOWED_CHANNEL_IDS: "C1",
  SLACK_PROGRESS_BOT_USER_ID: "U2", SLACK_PROGRESS_SIGNING_SECRET: SIGNING_SECRET,
  MULTICA_PROGRESS_AGENT_ID: "intern", MULTICA_PROGRESS_PROJECT_ID: "progress",
  MULTICA_WORKSPACE_ID: "default", MULTICA_PROJECT_ID: "default", MULTICA_AGENT_ID: "default",
  KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "kv-test",
  QSTASH_TOKEN: "test", QSTASH_CURRENT_SIGNING_KEY: signingKey, QSTASH_NEXT_SIGNING_KEY: "next",
  RELAY_CONSUMER_URL: queueUrl,
});
const job = {
  taskType: "dm_card_enrich", teamId: "T01TEAM", clickerId: "U07HARVIE",
  dmChannelId: "D01HARVIE", dmMessageTs: "1797935001.000100", multicaIssueId: ISSUE_UUID,
};
const cardKey = dmFollowupThreadKey(job.teamId, job.dmChannelId, job.dmMessageTs);
const root = {
  id: ISSUE_UUID, project_id: PROJECT_ID, workspace_id: WORKSPACE_ID, status: "in_review",
  description: "## 问题摘要\n支付成功未入账", title: "支付", identifier: "FIN-555",
};
const bound = {
  teamId: job.teamId, clickerId: job.clickerId, dmChannelId: job.dmChannelId, dmMessageTs: job.dmMessageTs,
  multicaIssueId: ISSUE_UUID, identifier: "FIN-555", title: "支付", createdAt: "now",
  cardStatus: "following", summary: "支付成功未入账", sourceChannelId: "C0CF1GWLV5G",
};
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function queueRequest(data = job, valid = true) {
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify(data);
  const head = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ iss: "Upstash", sub: queueUrl, iat: now, nbf: now - 1, exp: now + 60,
    body: createHash("sha256").update(body).digest("base64url") })).toString("base64url");
  const token = head + "." + claims;
  const signature = token + "." + createHmac("sha256", signingKey).update(token).digest("base64url");
  return new Request(queueUrl, { method: "POST", body: valid ? body : body + " ", headers: { "upstash-signature": signature } });
}

describe("DM opening budget", () => {
  it.each(["accepted", "failed", "timeout", "tight", "insufficient", "unconfigured"])("keeps a bound card and ACK on %s", async mode => {
    vi.useFakeTimers();
    try {
      const store = new MemoryThreadStore();
      const notices: string[] = [];
      let publish: RequestInit | undefined, persisted = false;
      const fetchImpl: typeof fetch = async (url, init) => {
        const path = String(url);
        if (path.endsWith(ISSUE_UUID)) return Response.json(root);
        if (path.endsWith("conversations.open")) return Response.json({ ok: true, channel: { id: job.dmChannelId } });
        if (path.endsWith("chat.postMessage")) return Response.json({ ok: true, ts: job.dmMessageTs });
        if (path.endsWith("chat.postEphemeral")) {
          notices.push(JSON.parse(String(init?.body)).text);
          return Response.json({ ok: true });
        }
        if (path.includes("/v2/publish/")) {
          publish = init;
          persisted = !!await store.get(cardKey);
          if (mode === "timeout" || mode === "tight") return new Promise<Response>(() => {});
          if (mode === "failed") throw new Error("unavailable");
          return Response.json({ messageId: "job" });
        }
        throw new Error(path);
      };
      const runtime = loadDmFollowupRuntime(mode === "unconfigured" ? baseEnv() : queueEnv, fetchImpl, store);
      const budget = mode === "insufficient" ? 299 : mode === "tight" ? 310 : 2_900;
      const open = handleDmFollowupPayload(basePayload(), runtime, Date.now() + budget);
      await vi.advanceTimersByTimeAsync(Math.min(budget, 450));
      expect((await open).status).toBe(200);
      expect(notices[0]).toContain("✅");
      expect(JSON.parse((await store.get(cardKey))!).summary).toBe(bound.summary);
      if (mode === "insufficient" || mode === "unconfigured") {
        expect(publish).toBeUndefined();
      } else {
        expect(persisted).toBe(true);
        expect(JSON.parse(String(publish?.body))).toEqual(job);
        const key = `${job.teamId}:${job.dmChannelId}:${job.dmMessageTs}`;
        expect(publish?.headers).toMatchObject({
          "Upstash-Deduplication-Id": sha(`${queueUrl}:dm_card_enrich:${key}`),
          "Upstash-Flow-Control-Key": sha(`${queueUrl}:progress:${key}`),
          "Upstash-Flow-Control-Value": "parallelism=1",
        });
        if (mode === "timeout" || mode === "tight") expect(publish?.signal?.aborted).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

function consumerFixture() {
  const state = {
    raw: JSON.stringify(bound) as string | null, issue: { ...root }, followers: [job.clickerId],
    comments: [{ id: "one", issue_id: ISSUE_UUID, content: "一句话结论：款项已核对到账" }],
    late: false, writes: 0, updates: [] as string[], paths: [] as string[], failPaint: false,
    onComments() {}, beforeWrite() {}, afterWrite() {}, duringPaint() {},
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = String(input);
    state.paths.push(path);
    if (path === queueEnv.KV_REST_API_URL) {
      const [op, key, , target, expected, value] = JSON.parse(String(init?.body));
      if (op === "GET") {
        if (key === cardKey) return Response.json({ result: state.raw });
        if (key === `dm_followup_followers:${ISSUE_UUID}`) return Response.json({ result: JSON.stringify(state.followers) });
        if (key.startsWith("relay:")) return Response.json({ result: state.late ? "{}" : null });
      }
      if (op === "EVAL" && target === cardKey) {
        state.beforeWrite();
        if (expected !== state.raw) return Response.json({ result: 0 });
        state.raw = value;
        state.writes++;
        state.afterWrite();
        return Response.json({ result: 1 });
      }
    }
    if (path.includes("/api/issues/")) {
      if (new Headers(init?.headers).get("x-workspace-id") !== WORKSPACE_ID ||
          new Headers(init?.headers).get("authorization") !== "Bearer multica-secret" || init?.redirect !== "error")
        throw new Error("wrong duty auth");
      if (path.endsWith(ISSUE_UUID)) return Response.json(state.issue);
      if (path.endsWith(ISSUE_UUID + "/comments?recent=10")) {
        state.onComments();
        return Response.json(state.comments);
      }
    }
    if (path.endsWith("chat.update")) {
      state.updates.push(String(init?.body));
      state.duringPaint();
      return Response.json({ ok: !state.failPaint });
    }
    throw new Error(path);
  };
  return { state, deliver: (data = job, valid = true, env = queueEnv) => consumeQueue(queueRequest(data, valid), env, fetchImpl) };
}

describe("signed dm_card_enrich", () => {
  it.each(["done", "archive"])("preserves an upgrade while %s is loading followers", async op => {
    const store = new MemoryThreadStore();
    await store.set(cardKey, JSON.stringify(bound), 3600);
    const get = store.get.bind(store);
    store.get = async key => {
      if (key.startsWith("dm_followup_followers:"))
        await store.set(cardKey, JSON.stringify({ ...bound, summary: "核对完毕，已退款" }), 3600);
      return get(key);
    };
    const updates: string[] = [];
    const click = basePayload({
      channel: { id: job.dmChannelId }, message: { ts: job.dmMessageTs },
      actions: [{ action_id: `${DM_CARD_ACTION_PREFIX}:${op}`, value: JSON.stringify({ mid: ISSUE_UUID }) }],
    });
    await routeDmFollowupInteractivity(signedRequest(click), async () => new Response("unexpected"), baseEnv(),
      async (url, init) => {
        if (String(url).endsWith("/chat.update")) updates.push(String(init?.body));
        return Response.json({ ok: true });
      }, store);
    expect(JSON.parse((await get(cardKey))!)).toMatchObject({
      cardStatus: op === "done" ? "done" : "archived", summary: "核对完毕，已退款",
    });
    expect(updates[0]).toContain("核对完毕，已退款");
  });
  it("rejects a changed body before touching KV, Multica or Slack", async () => {
    const { state, deliver } = consumerFixture();
    expect((await deliver(job, false)).status).toBe(401);
    expect(state.paths).toEqual([]);
  });
  it.each(["missing", "team", "sender", "blocked", "mid", "source", "workspace", "project", "issue", "done", "archived"])(
    "ignores invalid or closed target %s", async mode => {
      const { state, deliver } = consumerFixture();
      const data = { ...job }, env = { ...queueEnv };
      if (mode === "missing") state.raw = null;
      if (mode === "team") data.teamId = "T2";
      if (mode === "sender") data.clickerId = "U08KUROKO";
      if (mode === "blocked") env.SLACK_BLOCKED_SENDER_IDS = job.clickerId;
      if (mode === "mid") data.multicaIssueId = "12345678";
      if (mode === "source") env.SLACK_BLOCKED_CHANNEL_IDS = bound.sourceChannelId;
      if (mode === "workspace") state.issue.workspace_id = "other";
      if (mode === "project") state.issue.project_id = "progress";
      if (mode === "issue") state.issue.id = "different";
      if (mode === "done" || mode === "archived") state.raw = JSON.stringify({ ...bound, cardStatus: mode });
      expect(await (await deliver(data, true, env)).json()).toEqual({ action: "ignored" });
      expect(state.paths.some(path => path.includes("/comments"))).toBe(false);
      expect(state.writes).toBe(0);
      expect(state.updates).toEqual([]);
    });
  it.each(["done", "archived", "thinking"])("rereads the latest %s and followers after Multica", async cardStatus => {
    const { state, deliver } = consumerFixture();
    state.onComments = () => {
      state.raw = JSON.stringify({ ...bound, cardStatus });
      state.followers.push("U08KUROKO");
    };
    expect((await deliver()).status).toBe(200);
    const current = JSON.parse(state.raw!);
    expect(current.cardStatus).toBe(cardStatus);
    if (cardStatus === "thinking") {
      expect(current.summary).toBe("款项已核对到账");
      expect(state.updates).toHaveLength(1);
      expect(state.updates[0]).toContain("正在思考");
      expect(state.updates[0]).toContain("<@U08KUROKO>");
      expect(state.updates[0]).not.toContain("<@U07HARVIE>");
    } else {
      expect(current.summary).toBe(bound.summary);
      expect(state.updates).toEqual([]);
      expect(state.writes).toBe(0);
    }
  });
  it.each(["beforeWrite", "afterWrite", "duringPaint"] as const)("protects a terminal click at %s", async when => {
    const { state, deliver } = consumerFixture();
    state[when] = () => { state.raw = JSON.stringify({ ...JSON.parse(state.raw!), cardStatus: "done" }); };
    expect((await deliver()).status).toBe(200);
    expect(JSON.parse(state.raw!).cardStatus).toBe("done");
    if (when === "duringPaint") expect(state.updates.at(-1)).toContain("Done");
    else expect(state.updates).toEqual([]);
  });
  it("leaves a late job, noise or mismatched comments alone and deduplicates retries", async () => {
    const { state, deliver } = consumerFixture();
    state.late = true;
    expect(await (await deliver()).json()).toEqual({ action: "unchanged" });
    state.late = false;
    state.comments[0].issue_id = "other";
    expect(await (await deliver()).json()).toEqual({ action: "unchanged" });
    state.comments[0] = { id: "1", issue_id: ISSUE_UUID, content: "收到" };
    expect(await (await deliver()).json()).toEqual({ action: "unchanged" });
    expect(state.writes).toBe(0);
    state.comments[0].content = "最新结论已确认";
    expect(await (await deliver()).json()).toEqual({ action: "enriched" });
    expect(await (await deliver()).json()).toEqual({ action: "unchanged" });
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]).toContain("最新结论已确认");
  });
  it("allows a retry when chat.update fails", async () => {
    const { state, deliver } = consumerFixture();
    state.failPaint = true;
    expect((await deliver()).status).toBe(503);
    expect(JSON.parse(state.raw!).summary).toBe(bound.summary);
    state.failPaint = false;
    expect(await (await deliver()).json()).toEqual({ action: "enriched" });
  });
});

describe("progress relay duty prefetch", () => {
  const event = {
    routeId: "progress", taskType: "progress_update", teamId: job.teamId, channelId: job.dmChannelId,
    threadTs: job.dmMessageTs, messageTs: "1797935099.000200", senderUserId: job.clickerId,
    text: "最新进展？", mention: { type: "user", id: "U2" }, operation: "dispatch",
  } as const;
  async function fixture(mode = "ok") {
    const store = new MemoryThreadStore();
    await store.set(cardKey, JSON.stringify(bound), 3600);
    const config = {
      store, multicaApiBaseUrl: "https://multica.example", multicaApiToken: "test",
      multicaWorkspaceId: WORKSPACE_ID, multicaProjectId: "progress", multicaAgentId: "intern",
    };
    const calls: string[] = [], descriptions: string[] = [];
    let commentSignal: AbortSignal | null | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/api/issues/search?")) return Response.json({ issues: [] });
      if (url.endsWith("/api/agents/intern")) return Response.json({ id: "intern", workspace_id: WORKSPACE_ID });
      if (url.endsWith(ISSUE_UUID)) {
        if (mode === "network") throw new Error("upstream error");
        return Response.json({
          ...root, workspace_id: mode === "workspace" ? "other" : WORKSPACE_ID,
          project_id: mode === "project" ? "progress" : PROJECT_ID,
          description: "## 现象\n已确认流水" + "甲".repeat(2000) + "\n<!-- hidden -->",
        });
      }
      if (url.includes(ISSUE_UUID + "/comments")) {
        commentSignal = init?.signal;
        if (mode === "timeout") return new Promise<Response>(() => {});
        if (mode === "failed") return new Response("", { status: 503 });
        return Response.json([
          { id: "0", content: "最旧评论应省略" },
          { id: "1", content: "第一条补充" + "乙".repeat(1800) },
          { id: "2", content: "第二条补充" + "丙".repeat(1800) },
          { id: "3", content: "```json\n" + JSON.stringify({ private_field: "untrusted".repeat(10000) }) + "\n```" },
          { id: "4", content: "一句话结论：刚完成核账 <@U1> <!-- hidden -->" + "丁".repeat(1800) },
        ]);
      }
      if (url.endsWith("/api/issues") && init?.method === "POST") {
        descriptions.push(JSON.parse(String(init.body)).description);
        if (mode === "retry" && descriptions.length === 1) return new Response("", { status: 400 });
        return Response.json({ id: "relay", title: "test" });
      }
      throw new Error("unhandled request");
    };
    const write = vi.spyOn(store, "set");
    return { calls, descriptions, write, signal: () => commentSignal,
      route: (user = job.clickerId) => routeSlackThreadEvent({ ...event, senderUserId: user }, config, fetchImpl) };
  }
  it("uses duty scope, clips three latest comments, quotes untrusted text and freezes only compact evidence", async () => {
    const f = await fixture("retry");
    await expect(f.route()).rejects.toThrow("multica_http_error");
    expect((await f.route()).action).toBe("created");
    expect(f.descriptions[0]).toBe(f.descriptions[1]);
    expect(f.calls.filter(url => url.endsWith(ISSUE_UUID))).toHaveLength(1);
    expect(f.calls.filter(url => url.includes(ISSUE_UUID + "/comments"))).toHaveLength(1);
    const text = f.descriptions[0];
    expect(text).toContain("## 绑定主单最新上下文（Relay 预取）");
    expect(text).toContain("已确认流水");
    expect(text).toContain("若上方预取上下文已足够回答用户问题");
    expect(text).toContain("刚完成核账");
    expect(text).toContain("第一条补充");
    expect(text.indexOf("刚完成核账")).toBeLessThan(text.indexOf("第二条补充"));
    expect(text).not.toMatch(/hidden|private_field|untrusted|最旧评论应省略|<@U1>/u);
    expect(readTaskMessage(text).threadTs).toBe(job.dmMessageTs);
    const frozen = f.write.mock.calls.find(([key]) => key.endsWith(":envelope"))![1];
    expect(frozen).not.toMatch(/hidden|private_field|untrusted/u);
    const context = JSON.parse(frozen).dutyContext;
    expect(context).toContain("主单状态：in_review");
    expect(context.length).toBeLessThanOrEqual(3500);
    expect(context.match(/甲/gu)!.length).toBeLessThan(700);
  });
  it.each(["network", "workspace", "project", "failed", "sender"])("creates the relay without leaking context on %s", async mode => {
    const f = await fixture(mode);
    expect((await f.route(mode === "sender" ? "U08KUROKO" : job.clickerId)).action).toBe("created");
    expect(f.descriptions[0]).not.toMatch(/Relay 预取|已确认流水|刚完成核账/u);
    if (mode !== "failed") expect(f.calls.some(path => path.includes("/comments"))).toBe(false);
    if (mode === "sender") expect(f.descriptions[0]).not.toContain(ISSUE_UUID);
  });
  it("bounds the whole read to 2500 ms even if the comments transport ignores abort", async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture("timeout");
      const work = f.route();
      await vi.advanceTimersByTimeAsync(2499);
      expect(f.descriptions).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect((await work).action).toBe("created");
      expect(f.signal()?.aborted).toBe(true);
      expect(f.descriptions[0]).not.toContain("Relay 预取");
    } finally {
      vi.useRealTimers();
    }
  });
});
