import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { consumeQueue } from "../src/http.js";
import { loadSentryActionRuntime, routeSentryActionInteractivity, syncMulticaClosed } from "../src/sentry-action.js";
import {
  ownedSentryBatchEntries, parseSentryBatchValue, routeSentryBatchInteractivity, type SentryBatchTask,
} from "../src/sentry-batch-resolve.js";
import { MemoryThreadStore } from "../src/thread-store.js";

const CLICKER = "U111";
const PEER = "W222";
const MID = "01a27c73-a136-7080-93e9-e76e3701539c";
const SOURCE = "1798101201.000100";
const THREAD = "1798101001.000100";
const HOOK = "https://hooks.slack.com/actions/T1/B1/abc";
const SECRET = "test-intern-secret";
const env = {
  SLACK_SIGNING_SECRET: SECRET, SLACK_INTERN_SIGNING_SECRET: SECRET, SLACK_INTERN_BOT_TOKEN: "test",
  SLACK_TEAM_ID: "T1", SLACK_ALLOWED_CHANNEL_IDS: "C1", SENTRY_ACTION_ALLOWED_CHANNEL_IDS: "C1",
  SLACK_PROGRESS_ALLOWED_SENDER_IDS: CLICKER + "," + PEER, SLACK_TARGET_USER_IDS: CLICKER,
  SLACK_USER_TOKEN: "test", RELAY_OWNER_SLACK_USER_ID: CLICKER, SENTRY_AUTH_TOKEN: "test",
  MULTICA_API_BASE_URL: "https://multica.example", MULTICA_API_TOKEN: "test", MULTICA_WORKSPACE_ID: "ws",
  MULTICA_PROJECT_ID: "project", MULTICA_AGENT_ID: "agent", SENTRY_DUTY_MULTICA_PROJECT_ID: "duty",
  KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "test",
  QSTASH_TOKEN: "test", QSTASH_CURRENT_SIGNING_KEY: "test-queue-key", QSTASH_NEXT_SIGNING_KEY: "next",
  RELAY_CONSUMER_URL: "https://relay.example/api/queue/consume",
};
const scope = { teamId: "T1", channelId: "C1", sourceMessageTs: SOURCE, threadTs: THREAD, noticeThreadTs: THREAD, clickerId: CLICKER, responseUrl: HOOK };
const batchLock = `sentry_batch_lock:moego-ey:${SOURCE}:${CLICKER}`;
type Entry = SentryBatchTask["entries"][number];
const entry = (sid: string, mid = "", owners = [CLICKER]): Entry => [sid, mid, owners];
const defaultEntries = [entry("111", MID, [PEER, CLICKER]), entry("222", "", [PEER]), entry("111")];
const encode = (i: unknown[]) => JSON.stringify({ v: 1, i });

function slackRequest(entries: Entry[] = defaultEntries, overrides: {
  user?: string; channel?: string; team?: string; signature?: string; actionId?: string; actionType?: string; value?: string; threadTs?: string | null;
} = {}) {
  const payload = {
    type: "block_actions", team: { id: overrides.team ?? "T1" }, user: { id: overrides.user ?? CLICKER },
    channel: { id: overrides.channel ?? "C1" }, response_url: HOOK, message: { ts: SOURCE, thread_ts: overrides.threadTs === null ? undefined : overrides.threadTs ?? THREAD },
    actions: [{ type: overrides.actionType ?? "button", action_id: overrides.actionId ?? "fintech_sentry_batch_resolve:0a1b",
      action_ts: "1798102001.000100", value: overrides.value ?? encode(entries), selected_option: { value: "r|111||" } }],
  };
  const body = new URLSearchParams({ payload: JSON.stringify(payload) });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", overrides.signature ?? SECRET).update(`v0:${timestamp}:${body}`).digest("hex");
  return new Request("https://relay.example/api/slack/interactivity", {
    method: "POST", body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=" + signature },
  });
}

function queueRequest(task: SentryBatchTask, valid = true) {
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify(task);
  const base = (x: object) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const jwt = base({ alg: "HS256", typ: "JWT" }) + "." + base({
    iss: "Upstash", sub: env.RELAY_CONSUMER_URL, iat: now, nbf: now - 1, exp: now + 60,
    body: createHash("sha256").update(body).digest("base64url"),
  });
  const signature = createHmac("sha256", env.QSTASH_CURRENT_SIGNING_KEY).update(jwt).digest("base64url");
  return new Request(env.RELAY_CONSUMER_URL, {
    method: "POST", body: valid ? body : body + " ", headers: { "upstash-signature": jwt + "." + signature },
  });
}

function harness(channelPolicy: Partial<NodeJS.ProcessEnv> = {}) {
  const calls: { url: string; method: string; data: Record<string, unknown>; headers: Headers }[] = [];
  const kv = new MemoryThreadStore();
  const issues: Record<string, { status: string; project?: string; substatus?: string; denial?: number }> = {};
  const flags = { queueFail: false, ephemeralFail: false, multicaFail: false, multicaGetFail: false, multicaTransportFail: false, multicaProject: "duty" };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input), method = init?.method ?? "GET";
    const data: Record<string, unknown> = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, method, data, headers: new Headers(init?.headers) });
    if (url === env.KV_REST_API_URL) {
      const [op, key, ...args] = JSON.parse(String(init?.body));
      if (op === "SET") {
        const [value, nx, ex, ttl] = args;
        if (nx === "NX" && ex === "EX") {
          return Response.json({ result: await kv.setIfAbsent(key, value, +ttl) ? "OK" : null });
        }
        return Response.json({ error: "unexpected store operation" });
      }
      if (op === "EVAL") {
        await kv.releaseIfOwner(args[1], args[2]);
        return Response.json({ result: 1 });
      }
      throw new Error("Unexpected KV command");
    }
    if (url.includes("/v2/publish/")) return Response.json({ messageId: "queue-message" }, { status: flags.queueFail ? 503 : 200 });
    if (url.endsWith("/chat.postEphemeral")) return Response.json({ ok: !flags.ephemeralFail });
    if (url.startsWith("https://slack.com/api/") || url === HOOK) return Response.json({ ok: true });
    if (url.startsWith("https://multica.example/api/issues/")) {
      if (method === "GET") return Response.json(
        { id: MID, workspace_id: "ws", project_id: flags.multicaProject, status: "in_review" },
        { status: flags.multicaGetFail ? 502 : 200 },
      );
      if (flags.multicaTransportFail) throw new DOMException("Timed out", "TimeoutError");
      return Response.json({}, { status: flags.multicaFail ? 403 : 200 });
    }
    const sid = /\/issues\/([0-9]+)\/$/u.exec(url)?.[1] ?? "";
    const issue = issues[sid];
    if (issue?.denial) return Response.json({ secret_details: "hidden" }, { status: issue.denial });
    const status = method === "PUT" ? String(data.status) : issue?.status;
    return Response.json({
      id: sid, status, substatus: issue?.substatus, shortId: `BUSINESS-MOBILE-${sid}`,
      organization: { slug: "moego-ey" }, project: { slug: issue?.project ?? "business-mobile" },
      permalink: `https://moego-ey.sentry.io/issues/${sid}/`,
    });
  };
  const runtime = loadSentryActionRuntime({ ...env, ...channelPolicy }, fetchImpl, kv);
  const fallback = vi.fn(async () => new Response("", { status: 204 }));
  const route = (request: Request) => routeSentryBatchInteractivity(request, fallback, runtime, {
    queueUrl: "https://qstash.example", consumerUrl: env.RELAY_CONSUMER_URL, queueToken: "test",
  });
  const byUrl = (part: string) => calls.filter(({ url }) => url.includes(part));
  const enqueue = () => byUrl("/v2/publish/");
  const notice = () => byUrl("chat.postEphemeral");
  const audit = () => byUrl("chat.postMessage");
  const writes = () => calls.filter(({ method }) => method === "PUT");
  const consume = (entries: Entry[], valid = true, options: Partial<SentryBatchTask> = {}) => consumeQueue(queueRequest({
    ...scope, taskType: "sentry_batch_resolve", id: "a".repeat(64), org: "moego-ey", entries, lockOwner: MID, ...options,
  }, valid), { ...env, ...channelPolicy }, fetchImpl);
  return { route, consume, runtime, fetchImpl, kv, flags, issues, calls, fallback, enqueue, notice, audit, writes, byUrl };
}

describe("Sentry batch Slack admission", () => {
  it.each([
    [{ signature: "incorrect" }, 401], [{ team: "T2" }, 403], [{ channel: "C2" }, 403], [{ user: "U333" }, 403],
  ] as const)("rejects %o before external calls", async (override, status) => {
    const h = harness();
    expect((await h.route(slackRequest(defaultEntries, override))).status).toBe(status);
    expect(h.calls).toHaveLength(0);
    expect(h.fallback).not.toHaveBeenCalled();
  });

  it("requires an explicit channel allowlist and applies the blocked-sender list over an allowed sender", async () => {
    const h = harness();
    h.runtime.blockedSenderIds.add(CLICKER);
    expect((await h.route(slackRequest())).status).toBe(403);
    h.runtime.blockedSenderIds.clear();
    h.runtime.allowedChannelIds = undefined;
    expect((await h.route(slackRequest())).status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it("admits the production-style progress channel without a Sentry override and limits it to that channel", async () => {
    const digestChannel = "C0CLX3BH0Q7";
    const h = harness({ SENTRY_ACTION_ALLOWED_CHANNEL_IDS: undefined, SLACK_PROGRESS_CHANNEL_ID: digestChannel,
      SLACK_ALLOWED_CHANNEL_IDS: "COTHER", SLACK_PROGRESS_BOT_USER_ID: "UPROGRESS", SLACK_PROGRESS_SIGNING_SECRET: SECRET,
      MULTICA_PROGRESS_WORKSPACE_ID: "ws", MULTICA_PROGRESS_PROJECT_ID: "progress", MULTICA_PROGRESS_AGENT_ID: "progress-agent" });
    const accepted = await h.route(slackRequest(defaultEntries, { channel: digestChannel }));
    expect(accepted.status).toBe(200);
    expect(h.enqueue()).toHaveLength(1);
    expect((await h.route(slackRequest(defaultEntries, { channel: "COTHER" }))).status).toBe(403);
    expect((await (await h.consume([entry("111")], true, { channelId: digestChannel })).json()).action).toBe("completed");
  });

  it("prefers a Sentry override and accepts only explicit generic channels as the final fallback", async () => {
    const override = harness({ SENTRY_ACTION_ALLOWED_CHANNEL_IDS: "C1", SLACK_PROGRESS_CHANNEL_ID: "CPROGRESS",
      SLACK_ALLOWED_CHANNEL_IDS: "COTHER" });
    expect((await override.route(slackRequest(defaultEntries, { channel: "CPROGRESS" }))).status).toBe(403);
    expect((await override.route(slackRequest())).status).toBe(200);
    const fallback = harness({ SENTRY_ACTION_ALLOWED_CHANNEL_IDS: undefined, SLACK_PROGRESS_CHANNEL_ID: undefined,
      SLACK_ALLOWED_CHANNEL_IDS: "C1, DIGNORED, COTHER" });
    expect((await fallback.route(slackRequest())).status).toBe(200);
    expect((await fallback.route(slackRequest(defaultEntries, { channel: "CUNLISTED" }))).status).toBe(403);
    const wildcard = harness({ SENTRY_ACTION_ALLOWED_CHANNEL_IDS: "all", SLACK_PROGRESS_CHANNEL_ID: "C1" });
    expect((await wildcard.route(slackRequest())).status).toBe(403);
  });

  it.each(["", "all", "*"])("fails closed for unrestricted or empty channel configuration %j", async (configured) => {
    const h = harness({ SENTRY_ACTION_ALLOWED_CHANNEL_IDS: undefined, SLACK_PROGRESS_CHANNEL_ID: undefined,
      SLACK_ALLOWED_CHANNEL_IDS: configured });
    expect((await h.route(slackRequest())).status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it.each([null, SOURCE, THREAD])("scopes private notices and public audit independently for thread %j", async (threadTs) => {
    const h = harness();
    expect((await h.route(slackRequest(defaultEntries, { threadTs }))).status).toBe(200);
    const expectedNoticeThread = threadTs === THREAD ? THREAD : undefined;
    expect(h.enqueue()[0]?.data.threadTs).toBe(threadTs ?? SOURCE);
    expect(h.enqueue()[0]?.data.noticeThreadTs).toBe(expectedNoticeThread);
    expect(h.notice()[0]?.data.thread_ts).toBe(expectedNoticeThread);

    h.issues["111"] = { status: "unresolved" };
    await h.consume([entry("111")], true, { threadTs: threadTs ?? SOURCE, noticeThreadTs: expectedNoticeThread });
    expect(h.notice()[1]?.data.thread_ts).toBe(expectedNoticeThread);
    expect(h.audit()[0]?.data.thread_ts).toBe(threadTs ?? SOURCE);
  });

  it("uses the remaining interaction budget for the ephemeral acknowledgement", async () => {
    const h = harness();
    const request = slackRequest();
    h.flags.ephemeralFail = true;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const abort = vi.spyOn(AbortSignal, "timeout");
    const original = h.runtime.fetchImpl;
    h.runtime.fetchImpl = async (input, init) => {
      if (String(input).includes("/v2/publish/")) clock.mockReturnValue(now + 1_850);
      if (String(input).endsWith("/chat.postEphemeral")) clock.mockReturnValue(now + 2_400);
      return original(input, init);
    };
    try {
      expect((await h.route(request)).status).toBe(200);
      expect(abort.mock.calls.map(([ms]) => ms)).toEqual(expect.arrayContaining([650, 100]));
      expect(h.byUrl(HOOK)).toHaveLength(1);
    } finally {
      abort.mockRestore();
      clock.mockRestore();
    }
  });

  it("rejects malformed wire tuples, trailing newline identifiers, bad versions and oversized UTF-8", () => {
    const values = [
      encode([entry("0")]), encode([entry("111\n")]), encode([entry("111", "short")]), encode([entry("111", "", ["<@U111>"])]),
      encode([entry("111", "", ["W222\n"])]), encode([["111", "", [CLICKER], "extra"]]), encode([]),
      JSON.stringify({ v: "1", i: defaultEntries }), encode([entry("111")]) + " ".repeat(1900), " ".repeat(1899) + "中",
    ];
    for (const value of values) expect(parseSentryBatchValue(value)).toBeNull();
    expect(ownedSentryBatchEntries(parseSentryBatchValue(encode(defaultEntries))!, CLICKER)).toEqual([defaultEntries[0]]);
  });

  it("privately explains zero owned items, falls back to response_url, and sends no queue or thread output", async () => {
    const h = harness();
    h.flags.ephemeralFail = true;
    expect((await h.route(slackRequest([entry("222", "", [PEER])]))).status).toBe(200);
    expect(h.notice()[0]?.data).toEqual(expect.objectContaining({ channel: "C1", user: CLICKER, text: expect.stringContaining("共 1 条") }));
    expect(h.byUrl(HOOK)[0]?.data).toEqual(expect.objectContaining({ response_type: "ephemeral", replace_original: false }));
    expect(h.enqueue()).toHaveLength(0);
    expect(h.audit()).toHaveLength(0);
  });

  it("queues only owned entries once while the source-message clicker lock is held", async () => {
    const h = harness();
    const lock = vi.spyOn(h.kv, "setIfAbsent");
    const [first, second] = await Promise.all([h.route(slackRequest()), h.route(slackRequest())]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(h.enqueue()).toHaveLength(1);
    expect(h.enqueue()[0]?.data).toEqual(expect.objectContaining({
      taskType: "sentry_batch_resolve", clickerId: CLICKER, org: "moego-ey", entries: [defaultEntries[0]],
    }));
    expect(h.enqueue()[0]?.headers.get("upstash-deduplication-id")).toMatch(/^[a-f0-9]{64}$/u);
    expect(lock).toHaveBeenCalledWith(batchLock, expect.any(String), 45, 500);
    expect(h.notice().map(c => c.data.text)).toEqual(expect.arrayContaining([
      expect.stringContaining("已受理"), expect.stringContaining("稍候片刻"),
    ]));
    expect(h.audit()).toHaveLength(0);
  });

  it("releases the clicker lock on publish failure and allows a new attempt", async () => {
    const h = harness();
    h.flags.queueFail = true;
    expect((await h.route(slackRequest())).status).toBe(200);
    expect(h.notice()[0]?.data.text).toContain("受理失败");
    expect(await h.kv.get(batchLock)).toBeNull();
    h.flags.queueFail = false;
    await h.route(slackRequest());
    expect(h.enqueue()).toHaveLength(2);
    expect(h.notice()[1]?.data.text).toContain("已受理");
  });

  it("leaves the original static_select route functional through the batch middleware", async () => {
    const h = harness();
    h.issues["111"] = { status: "unresolved" };
    const response = await routeSentryBatchInteractivity(
      slackRequest(defaultEntries, { actionType: "static_select", actionId: "fintech_sentry_action:111" }),
      (request) => routeSentryActionInteractivity(request, h.fallback, h.runtime), h.runtime,
    );
    expect(response.status).toBe(200);
    expect(h.writes()[0]?.data).toEqual({ status: "resolved", statusDetails: {} });
    expect(h.audit()).toHaveLength(1);
    expect(h.enqueue()).toHaveLength(0);
    expect(h.fallback).not.toHaveBeenCalled();
  });
});

describe("Sentry batch QStash consumer", () => {
  it("rejects invalid QStash signatures before Redis, Sentry or Slack", async () => {
    const h = harness();
    expect((await h.consume([entry("111")], false)).status).toBe(401);
    expect(h.calls).toHaveLength(0);
  });

  it("rechecks org, team, channel and owner scope before writes", async () => {
    const h = harness();
    for (const options of [{ org: "other-org" }, { teamId: "T2" }, { channelId: "C2" }, { clickerId: "U333" }]) {
      const response = await h.consume([entry("111")], true, options);
      expect(response.status).toBe(200);
      expect((await response.json()).reason).toBe("policy_changed");
    }
    const unowned = await h.consume([entry("222", "", [PEER])]);
    expect((await unowned.json()).reason).toBe("invalid_batch_ownership");
    expect(h.calls).toHaveLength(0);
  });

  it("summarizes partial success, terminal releases, archives, locks, denied projects and sanitized failures", async () => {
    const h = harness();
    Object.assign(h.issues, {
      "101": { status: "unresolved" }, "102": { status: "resolved", substatus: "resolved_in_next_release" },
      "103": { status: "ignored" }, "104": { status: "archived" },
      "105": { status: "unresolved", project: "moego-bff" },
      "106": { status: "unresolved", denial: 403 }, "107": { status: "unresolved", denial: 404 },
    });
    await h.kv.setIfAbsent("sentry_action_lock:moego-ey:108", "another-action", 30);
    await h.kv.setIfAbsent(batchLock, MID, 45);
    const data = [entry("101", MID), ...["102", "103", "104", "105", "106", "107", "108"].map(sid => entry(sid))];
    const result = await h.consume(data);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ action: "completed", resolved: 1, skipped: 4, failed: 3 });
    expect(h.writes().map(({ data }) => data)).toEqual([{ status: "resolved" }, { status: "done", suppress_run: true }]);
    expect(h.notice()).toHaveLength(1);
    const summary = String(h.notice()[0]?.data.text);
    for (const part of ["✅ 新 Resolve（1）", "⏭️ 已跳过（4）", "❌ 失败（3）", "Multica 已同步",
      "已 resolved", "已 ignored", "已 archived", "非白名单项目", "403 无权限", "404 未找到", "并发处理中"])
      expect(summary).toContain(part);
    expect(summary).toContain("<https://moego-ey.sentry.io/issues/104/|BUSINESS-MOBILE-104>");
    expect(summary).not.toContain("hidden");
    expect(h.audit()).toHaveLength(1);
    expect(h.audit()[0]?.data).toEqual(expect.objectContaining({ thread_ts: THREAD, text: expect.stringContaining("（另跳过 4 条已处理）") }));
    expect(h.byUrl("chat.update")).toHaveLength(0);
    expect(await h.kv.get(batchLock)).toBeNull();
    expect(await h.kv.get("sentry_action_lock:moego-ey:101")).toBeNull();
    expect(await h.kv.get("sentry_action_lock:moego-ey:108")).toBe("another-action");
    expect((await (await h.consume(data)).json()).action).toBe("duplicate");
    expect(h.notice()).toHaveLength(1);
    expect(h.audit()).toHaveLength(1);
    expect(h.writes()).toHaveLength(2);
  });

  it("never PUTs terminal issues or posts a thread when nothing was newly resolved", async () => {
    const h = harness();
    h.issues["101"] = { status: "resolved", substatus: "resolved_in_release" };
    h.issues["102"] = { status: "unresolved", substatus: "archived_forever" };
    expect((await h.consume([entry("101"), entry("102")])).status).toBe(200);
    expect(h.writes()).toHaveLength(0);
    expect(h.audit()).toHaveLength(0);
    expect(h.notice()).toHaveLength(1);
  });

  it("allows slow API calls a larger budget and uses 3 seconds for both Slack receipts", async () => {
    const h = harness();
    h.issues["111"] = { status: "unresolved" };
    const abort = vi.spyOn(AbortSignal, "timeout");
    try {
      expect((await h.consume([entry("111", MID)])).status).toBe(200);
      const budgets = abort.mock.calls.map(([ms]) => ms);
      expect(budgets.filter(ms => ms === 4000)).toHaveLength(4);
      expect(budgets.filter(ms => ms === 3000)).toHaveLength(2);
    } finally {
      abort.mockRestore();
    }
  });

  it.each(["GET", "PUT"])("releases the Multica sync key after a definite %s failure and allows a retry", async (method) => {
    const h = harness();
    h.flags.multicaGetFail = method === "GET";
    h.flags.multicaFail = method === "PUT";
    const options = { multicaIssueId: MID, clickerId: CLICKER, op: "r", timeoutMs: 1000 } as const;
    await expect(syncMulticaClosed(h.runtime, options)).rejects.toThrow(/multica_(get|put)_http_/u);
    expect(await h.kv.get("sentry_multica_synced:" + MID)).toBeNull();
    h.flags.multicaGetFail = false;
    h.flags.multicaFail = false;
    await expect(syncMulticaClosed(h.runtime, options)).resolves.toBe("synced");
  });

  it("keeps the sync claim when Multica PUT has an ambiguous transport timeout", async () => {
    const h = harness();
    h.flags.multicaTransportFail = true;
    const options = { multicaIssueId: MID, clickerId: CLICKER, op: "r", timeoutMs: 1000 } as const;
    await expect(syncMulticaClosed(h.runtime, options)).rejects.toThrow("Timed out");
    await expect(syncMulticaClosed(h.runtime, options)).resolves.toBe("already_claimed");
  });

  it.each(["failed PUT", "wrong Multica project"])("keeps Sentry success with a Multica sync note on %s", async (mode) => {
    const h = harness();
    h.issues["111"] = { status: "unresolved" };
    if (mode === "failed PUT") h.flags.multicaFail = true;
    else h.flags.multicaProject = "other";
    const result = await h.consume([entry("111", MID)]);
    expect((await result.json()).resolved).toBe(1);
    expect(h.writes()).toHaveLength(mode === "failed PUT" ? 2 : 1);
    expect(h.notice()[0]?.data.text).toContain("Multica 同步失败");
    expect(h.audit()[0]?.data.text).not.toContain("另跳过");
  });
});
