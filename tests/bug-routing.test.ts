import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptSlack, consumeQueue } from "../src/http.js";
import { env as chiefEnv } from "./chief-fixture.js";

vi.mock("@upstash/qstash", () => ({ Receiver: class { verify = async () => true; } }));
afterEach(() => vi.restoreAllMocks());
const env = {
  SLACK_SIGNING_SECRET: "test", SLACK_TEAM_ID: "T1", RELAY_OWNER_SLACK_USER_ID: "U1",
  SLACK_TARGET_USER_IDS: "U1", SLACK_TARGET_SUBTEAM_IDS: "S1", SLACK_ALLOWED_CHANNEL_IDS: "C1",
  SLACK_USER_TOKEN: "review-token", SLACK_BOT_TOKEN: "bug-token", SLACK_BUG_BOT_USER_ID: "UBUG",
  MULTICA_API_BASE_URL: "https://multica.test", MULTICA_API_TOKEN: "test",
  MULTICA_WORKSPACE_ID: "review-ws", MULTICA_PROJECT_ID: "review-project", MULTICA_AGENT_ID: "review-agent",
  MULTICA_BUG_WORKSPACE_ID: "bug-ws", MULTICA_BUG_PROJECT_ID: "bug-project", MULTICA_BUG_AGENT_ID: "bug-agent",
  KV_REST_API_URL: "https://kv.test", KV_REST_API_TOKEN: "test", QSTASH_TOKEN: "test",
  QSTASH_CURRENT_SIGNING_KEY: "test", QSTASH_NEXT_SIGNING_KEY: "test",
  RELAY_CONSUMER_URL: "https://relay.test/api/queue/consume",
};
const root = { type: "message", channel: "C1", user: "U1", ts: "100.000001", text: "<@UBUG> investigate" };
function request(
  event: unknown,
  signingSecret = "test",
  path = "/api/slack/events",
  authorizations?: Array<{ is_bot: boolean; user_id: string }>,
) {
  const body = JSON.stringify({
    type: "event_callback",
    team_id: "T1",
    ...(authorizations ? { authorizations } : {}),
    event,
  });
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request("https://relay.test" + path, { method: "POST", body, headers: {
    "x-slack-request-timestamp": ts,
    "x-slack-signature": "v0=" + createHmac("sha256", signingSecret).update(`v0:${ts}:${body}`).digest("hex"),
  } });
}
function fixture(options: { beforeAuth?: () => void; reactionFailure?: string; identity?: { team_id: string; user_id: string; bot_id?: string } } = {}) {
  const queued: { body: any; headers: Headers }[] = [];
  const kv = new Map<string, string>();
  const issues: any[] = [], comments: any[] = [], runs: any[] = [];
  const slackActors: string[] = [];
  const reactionAdds: { body: any; issueCount: number; commentCount: number }[] = [];
  const reactions = new Set<string>();
  let loseCreate = false, hideSearch = false;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const ws = headers.get("x-workspace-id");
    if (url.host === "qstash.upstash.io") {
      queued.push({ body, headers });
      return Response.json({ messageId: "queued" });
    }
    if (url.host === "kv.test") {
      const [op, key, value] = body;
      if (op === "GET") return Response.json({ result: kv.get(key) ?? null });
      if (op === "SET") {
        if (body.includes("NX") && kv.has(key)) return Response.json({ result: null });
        kv.set(key, value); return Response.json({ result: "OK" });
      }
      if (op === "EVAL") { if (kv.get(body[3]) === body[4]) kv.delete(body[3]); return Response.json({ result: 1 }); }
    }
    if (url.host === "slack.com") {
      slackActors.push(headers.get("authorization")!);
      if (url.pathname.endsWith("auth.test")) { options.beforeAuth?.(); return Response.json({ ok: true, ...(options.identity ?? { team_id: "T1", user_id: "UBUG", bot_id: "BBUG" }) }); }
      const target = `${body.channel ?? url.searchParams.get("channel")}:${body.timestamp ?? url.searchParams.get("timestamp")}`;
      if (url.pathname.endsWith("reactions.get")) return Response.json({ ok: true, message: { reactions: reactions.has(target) ? [{ name: "eyes", users: ["UBUG"] }] : [] } });
      if (url.pathname.endsWith("reactions.remove")) { reactions.delete(target); return Response.json({ ok: true }); }
      if (url.pathname.endsWith("reactions.add")) {
        reactionAdds.push({ body, issueCount: issues.length, commentCount: comments.length });
        if (options.reactionFailure === "transport") throw new Error("network failure");
        if (options.reactionFailure === "http") return Response.json({ ok: false }, { status: 503 });
        if (options.reactionFailure) return Response.json({ ok: false, error: options.reactionFailure });
        if (reactions.has(target)) return Response.json({ ok: false, error: "already_reacted" });
        reactions.add(target); return Response.json({ ok: true });
      }
    }
    if (url.pathname.startsWith("/api/agents/")) return Response.json({ id: url.pathname.split("/").at(-1), workspace_id: ws });
    if (url.pathname.endsWith("/search")) return Response.json({ issues: hideSearch ? [] : issues.filter(x => x.workspace_id === ws && x.description.includes(url.searchParams.get("q"))) });
    if (url.pathname === "/api/issues") {
      const issue = { ...body, id: `issue-${issues.length}`, workspace_id: ws }; issues.push(issue);
      runs.push({ id: `run-${issues.length}`, issue_id: issue.id, workspace_id: ws, agent_id: body.assignee_id, status: "running" });
      if (loseCreate) throw new Error("lost create response");
      return Response.json(issue);
    }
    const issue = issues.find(x => x.id === url.pathname.split("/")[3] && x.workspace_id === ws);
    if (issue) {
      if (url.pathname.endsWith("/task-runs")) return Response.json(runs.filter(x => x.issue_id === issue.id));
      if (url.pathname.endsWith("/cancel")) { runs.find(x => x.id === url.pathname.split("/").at(-2)).status = "cancelled"; return Response.json({}); }
      if (url.pathname.endsWith("/comments")) {
        if (init?.method === "POST") { const comment = { ...body, id: `comment-${comments.length}`, issue_id: issue.id }; comments.push(comment); return Response.json(comment); }
        return Response.json(comments.filter(x => x.issue_id === issue.id));
      }
      return Response.json(issue);
    }
    throw new Error(`unexpected ${url.pathname}`);
  };
  const admit = async (event: unknown, config: NodeJS.ProcessEnv = env) => acceptSlack(request(event), config, fetcher);
  const admitProgress = async (
    event: unknown,
    config: NodeJS.ProcessEnv,
    authorizations?: Array<{ is_bot: boolean; user_id: string }>,
  ) =>
    acceptSlack(
      request(event, "progress-secret", "/api/slack/progress", authorizations),
      config,
      fetcher,
      "progress",
    );
  const consume = (body: unknown, config: NodeJS.ProcessEnv = env, fetchImpl = fetcher) =>
    consumeQueue(new Request(env.RELAY_CONSUMER_URL, { method: "POST", body: JSON.stringify(body) }), config, fetchImpl);
  return { queued, kv, issues, comments, runs, slackActors, reactionAdds, reactions, fetcher, admit, admitProgress, consume,
    loseCreateResponse() { loseCreate = true; hideSearch = true; },
    restoreSearch() { loseCreate = false; hideSearch = false; },
  };
}

describe("Bug and Review routes", () => {
  it("adds Bot eyes to the triggering reply only after its issue is persisted", async () => {
    const f = fixture();
    await f.admit({ ...root, ts: "101.000001", thread_ts: root.ts });
    expect(f.slackActors).toEqual([]);
    expect(await (await f.consume(f.queued[0]!.body)).json()).toMatchObject({ action: "created" });
    expect(f.reactionAdds).toEqual([{ body: { channel: "C1", timestamp: "101.000001", name: "eyes" }, issueCount: 1, commentCount: 0 }]);
    expect(f.reactions.has("C1:101.000001")).toBe(true);
    expect(new Set(f.slackActors)).toEqual(new Set(["Bearer bug-token"]));
  });
  it("acknowledges each persisted follow-up once and skips paired event duplicates", async () => {
    const f = fixture(); await f.admit(root); await f.admit({ ...root, type: "app_mention" });
    await f.consume(f.queued[0]!.body); await f.consume(f.queued[1]!.body);
    await f.admit({ ...root, ts: "102.000001", thread_ts: root.ts });
    await f.consume(f.queued[2]!.body); await f.consume(f.queued[2]!.body);
    expect(f.reactionAdds.map(x => [x.body.timestamp, x.commentCount])).toEqual([[root.ts, 0], ["102.000001", 1]]);
    expect(f.issues).toHaveLength(1); expect(f.comments).toHaveLength(1);
  });
  it("releases the thread lock and accepts completed delivery when the deadline expires during eyes", async () => {
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 45000 ? deadline.signal : timeout(ms));
    const f = fixture({ beforeAuth: () => deadline.abort(new DOMException("Receipt deadline", "TimeoutError")) });
    await f.admit(root);
    const result = await f.consume(f.queued[0]!.body);
    expect(result.status).toBe(200); expect(await result.json()).toMatchObject({ action: "created" });
    expect(f.issues).toHaveLength(1);
    expect([...f.kv.entries()].some(([key, value]) => key.includes(":message:") && !key.endsWith(":envelope") && JSON.parse(value).phase === "done")).toBe(true);
    expect([...f.kv.keys()].filter(key => key.endsWith(":lock"))).toEqual([]);
  });
  it("leaves Review reactions to the Review agent", async () => {
    const f = fixture(); await f.admit({ ...root, text: "<@U1> review" }); await f.consume(f.queued[0]!.body);
    expect(f.slackActors).toEqual([]);
  });
  it.each(["missing_scope", "transport", "http"])("keeps Bug dispatch successful when eyes fails with %s", async reactionFailure => {
    const f = fixture({ reactionFailure }); await f.admit(root);
    const first = await f.consume(f.queued[0]!.body);
    expect(first.status).toBe(200); expect(await first.json()).toMatchObject({ action: "created" });
    expect(f.reactionAdds).toHaveLength(1);
    expect(await (await f.consume(f.queued[0]!.body)).json()).toMatchObject({ action: "duplicate" });
    expect(f.reactionAdds).toHaveLength(1); expect(f.issues).toHaveLength(1);
  });
  it.each([
    { team_id: "OTHER", user_id: "UBUG", bot_id: "BBUG" },
    { team_id: "T1", user_id: "OTHER", bot_id: "BOTHER" },
    { team_id: "T1", user_id: "UBUG" },
  ])("does not react using an unexpected Slack identity %j", async identity => {
    const f = fixture({ identity }); await f.admit(root);
    expect(await (await f.consume(f.queued[0]!.body)).json()).toMatchObject({ action: "created" });
    expect(f.slackActors.length).toBeGreaterThan(0); expect(f.reactionAdds).toEqual([]);
  });
  it("accepts existing Bot eyes and does not turn that into a queue retry", async () => {
    const f = fixture({ reactionFailure: "already_reacted" }); await f.admit(root);
    expect(await (await f.consume(f.queued[0]!.body)).json()).toMatchObject({ action: "created" });
    expect(f.reactionAdds).toHaveLength(1);
  });
  it("does not acknowledge an ambiguous create until it is recovered", async () => {
    const f = fixture(); f.loseCreateResponse(); await f.admit(root);
    expect((await f.consume(f.queued[0]!.body)).status).toBe(503); expect(f.reactionAdds).toEqual([]);
    f.restoreSearch(); expect(await (await f.consume(f.queued[0]!.body)).json()).toMatchObject({ action: "created" });
    expect(f.reactionAdds).toHaveLength(1);
  });
  it("cancellation removes Bot eyes and a delayed duplicate cannot add it back", async () => {
    const f = fixture(); await f.admit(root); await f.consume(f.queued[0]!.body);
    expect(f.reactions.has(`C1:${root.ts}`)).toBe(true);
    await f.admit({ ...root, user: "U1", ts: "102.000001", thread_ts: root.ts, text: "<@UBUG> cancel" });
    expect(await (await f.consume(f.queued[1]!.body)).json()).toMatchObject({ action: "cancelled" });
    expect(await (await f.consume(f.queued[0]!.body)).json()).toMatchObject({ action: "ignored" });
    expect(f.reactions.size).toBe(0); expect(f.reactionAdds).toHaveLength(1);
  });
  it.each(["message", "app_mention"])("accepts %s as a Bug request and creates a FinTech Resolver issue", async type => {
    const f = fixture();
    expect(await (await f.admit({ ...root, type })).json()).toMatchObject({ action: "accepted" });
    expect(f.queued[0]?.body).toMatchObject({ routeId: "bug", taskType: "bug_resolver" });
    expect(await (await f.consume(f.queued[0]?.body)).json()).toMatchObject({ action: "created" });
    expect(f.issues[0]).toMatchObject({ workspace_id: "bug-ws", project_id: "bug-project", assignee_id: "bug-agent", assignee_type: "agent" });
  });
  it("coalesces paired message/app_mention delivery without a second issue or comment", async () => {
    const f = fixture();
    await f.admit(root); await f.admit({ ...root, type: "app_mention" });
    expect(f.queued).toHaveLength(2);
    expect(f.queued[0]!.headers.get("Upstash-Deduplication-Id")).toBe(f.queued[1]!.headers.get("Upstash-Deduplication-Id"));
    await f.consume(f.queued[0]!.body); await f.consume(f.queued[1]!.body);
    expect(f.issues).toHaveLength(1); expect(f.comments).toHaveLength(0);
  });
  it("isolates two routes in one thread while preserving the Review target", async () => {
    const f = fixture();
    await f.admit({ ...root, text: "<@U1> review" }); await f.consume(f.queued[0]!.body);
    await f.admit({ ...root, ts: "101.000001", thread_ts: root.ts }); await f.consume(f.queued[1]!.body);
    expect(f.issues.map(x => [x.workspace_id, x.project_id, x.assignee_id])).toEqual([
      ["review-ws", "review-project", "review-agent"], ["bug-ws", "bug-project", "bug-agent"],
    ]);
    expect(f.queued[0]!.headers.get("Upstash-Flow-Control-Key")).not.toBe(f.queued[1]!.headers.get("Upstash-Flow-Control-Key"));
  });
  it("gives explicit bot mentions priority even when owner also mentions a group or self", async () => {
    const f = fixture();
    await f.admit({ ...root, user: "U1", text: "<@UBUG> <!subteam^S1> <@U1> fix" });
    expect(f.queued).toHaveLength(1); expect(f.queued[0]!.body.routeId).toBe("bug");
  });
  it("never lets Slack-supplied routing metadata select an agent", async () => {
    const f = fixture();
    await f.admit({ ...root, text: "<@U1> review", routeId: "bug", routeTarget: "forged" });
    await f.consume(f.queued[0]!.body);
    expect(f.issues[0].assignee_id).toBe("review-agent");
  });
  it.each([
    { bot_id: "B1" }, { user: "UBUG" }, { channel: "C2" }, { subtype: "message_changed" },
  ])("does not forward excluded Bug input %j", async change => {
    const f = fixture(); await f.admit({ ...root, ...change }); expect(f.queued).toHaveLength(0);
  });
  it("rejects unknown routes before touching state", async () => {
    const f = fixture();
    const response = await f.consume({ teamId: "T1", channelId: "C1", senderUserId: "U2", threadTs: root.ts, messageTs: root.ts, text: "<@U1> review", mention: { type: "user", id: "U1" }, routeId: "unknown", routeTarget: "x" });
    expect(await response.json()).toMatchObject({ action: "rejected", error: "invalid_event" });
    expect(f.kv.size).toBe(0); expect(f.issues).toHaveLength(0);
  });
  it.each(["MULTICA_BUG_AGENT_ID", "MULTICA_BUG_PROJECT_ID", "MULTICA_BUG_WORKSPACE_ID"])("does not retarget queued work after %s changes", async key => {
    const f = fixture(); await f.admit(root);
    const response = await f.consume(f.queued[0]?.body, { ...env, [key]: "changed" });
    expect(await response.json()).toMatchObject({ action: "ignored", reason: "route_changed" });
    expect(f.issues).toHaveLength(0); expect(f.kv.size).toBe(0);
  });
  it("fails closed for partial Bug routing configuration", async () => {
    const f = fixture();
    expect((await f.admit(root, { ...env, MULTICA_BUG_AGENT_ID: "" })).status).toBe(500);
    expect(f.queued).toHaveLength(0);
  });
  it("allows only the Owner to cancel Bug work using Bot cleanup", async () => {
    const f = fixture(); await f.admit(root); await f.consume(f.queued[0]?.body);
    await f.admit({ ...root, ts: "102.000001", thread_ts: root.ts, text: "<@UBUG> 取消" });
    expect(await (await f.consume(f.queued[1]?.body)).json()).toMatchObject({ action: "cancelled" });
    expect(f.runs[0].status).toBe("cancelled");
    expect(f.slackActors.length).toBeGreaterThan(0);
    expect(new Set(f.slackActors)).toEqual(new Set(["Bearer bug-token"]));
  });
  it("keeps Owner cancellation retryable until an ambiguous create is recovered", async () => {
    const f = fixture(); f.loseCreateResponse();
    await f.admit(root); expect((await f.consume(f.queued[0]?.body)).status).toBe(503);
    await f.admit({ ...root, ts: "102.000001", thread_ts: root.ts, text: "<@UBUG> cancel" });
    const pending = await f.consume(f.queued[1]?.body);
    expect(pending.status).toBe(503);
    expect(await pending.json()).toMatchObject({ error: "cancellation_pending", retryable: true });
    await f.admit({ ...root, ts: "102.500000", thread_ts: root.ts, text: "<@UBUG> detail during cancellation" });
    expect(await (await f.consume(f.queued[2]?.body)).json()).toMatchObject({ action: "ignored" });
    f.restoreSearch();
    expect(await (await f.consume(f.queued[1]?.body)).json()).toMatchObject({ action: "cancelled" });
    expect(f.issues).toHaveLength(1); expect(f.runs[0].status).toBe("cancelled");
  });
  it.each(["awaiting run", "before cancel", "lost receipt", "cleanup"])("resumes an old Bug cancellation as Owner only (%s)", async failure => {
    const f = fixture();
    // Generate real persisted state for a previously authorized U2, then enforce U1 as Owner.
    const prior = { ...env, RELAY_OWNER_SLACK_USER_ID: "U2" };
    const current = { ...chiefEnv, ...env };
    const command = { ...root, thread_ts: root.ts, text: "<@UBUG> 取消" };
    await f.admit({ ...root, user: "U2" }, prior);
    await f.consume(f.queued[0]!.body, prior);
    await f.admit({ ...command, user: "U2", ts: "102.000001" }, prior);
    const pending = f.queued[1]!.body;
    const interrupted: typeof fetch = async (input, init) => {
      if (failure === "awaiting run" && String(input).endsWith("/task-runs")) return Response.json([]);
      const cancel = String(input).endsWith("/cancel");
      if ((failure === "before cancel" && cancel) || (failure === "cleanup" && String(input).endsWith("/reactions.remove")))
        throw new Error("request interrupted");
      const response = await f.fetcher(input, init);
      if (failure === "lost receipt" && cancel) throw new Error("response lost");
      return response;
    };
    expect((await f.consume(pending, prior, interrupted)).status).toBe(503);
    const thread = [...f.kv.keys()].find(key => key.includes(":thread:"))!;
    const cancellation = () => JSON.parse(f.kv.get(thread)!).cancellation;
    expect(cancellation().phase).toBe(failure === "cleanup" ? "cleaning" : "cancelling");
    expect(cancellation().runIds).toEqual(failure === "awaiting run" ? undefined : ["run-1"]);
    const alreadyCancelled = failure === "lost receipt" || failure === "cleanup";
    expect(f.runs[0].status).toBe(alreadyCancelled ? "cancelled" : "running");
    expect(f.reactions.size).toBe(1);
    const replay = vi.fn(f.fetcher);
    expect(await (await f.consume(pending, current, replay)).json()).toMatchObject({ action: "ignored", reason: "policy_changed" });
    expect(replay).not.toHaveBeenCalled();
    await f.admit({ ...command, ts: "103.000001" }, current);
    const ownerCancel = f.queued[2]!.body;
    expect(ownerCancel).toMatchObject({ senderUserId: "U1", routeId: "bug", operation: "cancel" });
    expect(await (await f.consume(ownerCancel, current, replay)).json()).toMatchObject({ action: "cancelled" });
    expect(cancellation()).toMatchObject({ phase: "done", outcome: "cancelled" });
    expect(f.runs[0].status).toBe("cancelled");
    expect(f.reactions.size).toBe(0);
    expect(await (await f.consume(ownerCancel, current, replay)).json()).toMatchObject({ action: "ignored" });
    expect(replay.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(alreadyCancelled ? 0 : 1);
    expect(f.issues).toHaveLength(1);
  });
  it.each([true, false])("rejects old Review DMs before any external call with route metadata=%s", async routed => {
    const f = fixture();
    const config = { ...env, SLACK_ALLOWED_CHANNEL_IDS: "all", CHIEF_LEDGER_ENABLED: "false" };
    const event = { ...root, channel: "D2", channel_type: "im", user: "U2", text: "<@UBUG> <@U1> help" };
    const userOnly = request(event, "test", "/api/slack/events", [{ user_id: "U1", is_bot: false }]);
    expect(await (await acceptSlack(userOnly, config, f.fetcher)).json()).toMatchObject({ action: "ignored" });
    expect(f.queued).toEqual([]);
    // Use the real Review target fingerprint, then reproduce the old DM payload on both queue formats.
    await f.admit({ ...root, user: event.user, text: event.text }, config);
    const { routeId, routeTarget, ...legacy } = f.queued[0]!.body;
    expect(routeId).toBe("review");
    const job = { ...legacy, channelId: event.channel, ...(routed ? { routeId, routeTarget } : {}) };
    const fetcher = vi.fn(f.fetcher);
    const response = await f.consume(job, config, fetcher);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ action: "ignored", reason: "policy_changed" });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("reuses legacy Review state when the queued payload has no route metadata", async () => {
    const f = fixture(); await f.admit({ ...root, text: "<@U1> review" });
    const { routeId, routeTarget, ...legacy } = f.queued[0]!.body;
    expect(await (await f.consume(legacy)).json()).toMatchObject({ action: "created" });
    expect(await (await f.consume(f.queued[0]!.body)).json()).toMatchObject({ action: "duplicate" });
    expect(f.issues).toHaveLength(1);
  });
  it("drops a non-Owner cancellation before enqueue without poisoning later messages", async () => {
    const f = fixture(); await f.admit(root); await f.consume(f.queued[0]?.body);
    const cancel = { ...root, user: "U3", ts: "102.000001", thread_ts: root.ts, text: "<@UBUG> cancel" };
    expect(await (await f.admit(cancel)).json()).toMatchObject({ action: "ignored" });
    expect(f.queued).toHaveLength(1);
    expect(f.runs[0].status).toBe("running");
    await f.admit({ ...root, ts: "103.000001", thread_ts: root.ts, text: "<@UBUG> extra detail" });
    expect(await (await f.consume(f.queued[1]?.body)).json()).toMatchObject({ action: "comment_persisted" });
  });
  it("requires Owner identity in addition to the Bug allowlist without blocking Review senders", async () => {
    const restrictedEnv = { ...env, SLACK_ALLOWED_SENDER_IDS: "all", SLACK_BUG_ALLOWED_SENDER_IDS: "U1,U2" };
    const f = fixture();
    for (const user of ["U2", "U3"]) {
      expect(await (await f.admit({ ...root, user }, restrictedEnv)).json())
        .toMatchObject({ action: "ignored", reason: "not_allowed" });
    }
    expect(await (await f.admit(root, { ...env, SLACK_BUG_ALLOWED_SENDER_IDS: "U2" })).json())
      .toMatchObject({ action: "ignored", reason: "not_allowed" });
    expect(await (await f.admit({ ...root, user: "U3", text: "<@U1> review" }, restrictedEnv)).json())
      .toMatchObject({ action: "accepted" });
    expect(await (await f.admit({ ...root, ts: "101.000001" }, restrictedEnv)).json())
      .toMatchObject({ action: "accepted" });
    expect(f.queued.map(x => [x.body.routeId, x.body.senderUserId])).toEqual([
      ["review", "U3"], ["bug", "U1"],
    ]);
    expect(await (await f.consume(f.queued[1]!.body, restrictedEnv)).json()).toMatchObject({ action: "created" });
  });
  it("enforces tightened SLACK_BUG_ALLOWED_SENDER_IDS during queue consumption and fails closed on invalid IDs", async () => {
    const f = fixture();
    await f.admit(root);
    expect(f.queued).toHaveLength(1);
    const tightened = { ...env, SLACK_BUG_ALLOWED_SENDER_IDS: "U2" };
    expect(await (await f.consume(f.queued[0]!.body, tightened)).json())
      .toMatchObject({ action: "ignored", reason: "policy_changed" });
    expect(f.issues).toHaveLength(0);
    expect((await f.admit(root, { ...env, SLACK_BUG_ALLOWED_SENDER_IDS: "bad-id" })).status).toBe(500);
  });
});

const progressEnv = {
  ...env,
  SLACK_PROGRESS_BOT_USER_ID: "UPROGRESS",
  SLACK_PROGRESS_SIGNING_SECRET: "progress-secret",
  SLACK_PROGRESS_CHANNEL_ID: "C1",
  MULTICA_PROGRESS_WORKSPACE_ID: "progress-ws",
  MULTICA_PROGRESS_PROJECT_ID: "progress-project",
  MULTICA_PROGRESS_AGENT_ID: "progress-agent",
};

describe("rica-intern route", () => {
  it("isolates a progress mention from Rbot and Review in the same thread", async () => {
    const f = fixture();
    const mentioned = { ...root, user: "U2", type: "app_mention", text: "<@UPROGRESS> 哪些需要补证" };
    expect(await (await f.admitProgress(mentioned, progressEnv)).json()).toMatchObject({ action: "accepted" });
    expect(f.queued[0]?.body).toMatchObject({ routeId: "progress", taskType: "progress_update" });
    await f.admit({ ...root, type: "app_mention" }, progressEnv);
    expect(f.queued[0]!.headers.get("Upstash-Deduplication-Id")).not.toBe(f.queued[1]!.headers.get("Upstash-Deduplication-Id"));
    expect(await (await f.consume(f.queued[0]!.body, progressEnv)).json()).toMatchObject({ action: "created" });
    expect(f.issues[0]).toMatchObject({ workspace_id: "progress-ws", project_id: "progress-project", assignee_id: "progress-agent" });
    expect(f.reactionAdds).toHaveLength(0);
    expect(f.slackActors).toHaveLength(0);
  });
  it("accepts only signed mentions in the configured channel", async () => {
    const f = fixture();
    const event = { ...root, type: "app_mention", text: "<@UPROGRESS> 进度" };
    expect((await f.admitProgress({ ...event, channel: "C2" }, progressEnv)).status).toBe(200);
    expect((await f.admitProgress({ ...event, type: "message" }, progressEnv)).status).toBe(200);
    expect(await (await acceptSlack(request(event), progressEnv, vi.fn(), "progress")).json()).toMatchObject({ error: "invalid_slack_signature" });
    expect(f.queued).toHaveLength(0);
  });
  it("rejects partial configuration and stale queued targets", async () => {
    const f = fixture();
    const event = { ...root, type: "app_mention", text: "<@UPROGRESS> 进度" };
    expect((await f.admitProgress(event, { ...progressEnv, MULTICA_PROGRESS_AGENT_ID: "" })).status).toBe(500);
    await f.admitProgress(event, progressEnv);
    expect(await (await f.consume(f.queued[0]!.body, { ...progressEnv, MULTICA_PROGRESS_AGENT_ID: "changed" })).json())
      .toMatchObject({ action: "ignored", reason: "route_changed" });
    expect(f.issues).toHaveLength(0);
  });
  it("accepts DM messages without @mention for both Rbot and RIntern while preventing cross-DM leaks and enforcing sender allowlists", async () => {
    const f = fixture();
    const dmEnv = {
      ...progressEnv,
      SLACK_ALLOWED_CHANNEL_IDS: "C1",
      SLACK_BUG_ALLOWED_SENDER_IDS: "U1,U2",
      SLACK_PROGRESS_CHANNEL_ID: "all",
      SLACK_PROGRESS_ALLOWED_SENDER_IDS: "U1",
    };

    // 1. With Chief disabled, only the Owner can use the authorized Rbot DM fallback.
    const rbotDm = { ...root, channel: "D12345", channel_type: "im", text: "帮我查下这个退款报错" };
    const rbotReq = request(rbotDm, "test", "/api/slack/events", [{ is_bot: true, user_id: "UBUG" }]);
    expect(await (await acceptSlack(rbotReq, dmEnv, f.fetcher)).json()).toMatchObject({ action: "accepted" });
    expect(f.queued[0]?.body).toMatchObject({ routeId: "bug", taskType: "bug_resolver", mention: { type: "user", id: "UBUG" } });
    expect(await (await f.consume(f.queued[0]!.body, dmEnv)).json()).toMatchObject({ action: "created" });

    // 1b. User-event DM to a coworker or to RIntern (NO bot authorization for UBUG) -> MUST NOT leak into Rbot even when mentioning <@UBUG>!
    const otherDmReq = request(
      { ...rbotDm, channel: "D99999", user: "U1", ts: "100.500001", text: "让 <@UBUG> 明天看看这个" },
      "test",
      "/api/slack/events",
      [{ is_bot: false, user_id: "U1" }],
    );
    expect(await (await acceptSlack(otherDmReq, dmEnv, f.fetcher)).json()).toMatchObject({ action: "ignored", reason: "not_addressed" });

    // 1c. Real 1:1 Rbot DM mentioning @Rica or @subteam stays on bug route (not hijacked to review)
    const rbotDmMentioningOwner = request(
      { ...rbotDm, ts: "100.600001", text: "帮 <@U1> 和 <!subteam^S1> 查下线上报错" },
      "test",
      "/api/slack/events",
      [{ is_bot: true, user_id: "UBUG" }],
    );
    expect(await (await acceptSlack(rbotDmMentioningOwner, dmEnv, f.fetcher)).json()).toMatchObject({ action: "accepted" });
    expect(f.queued.at(-1)?.body).toMatchObject({ routeId: "bug", taskType: "bug_resolver" });

    // 2. Rbot DM from unauthorized sender U3 -> blocked
    const rbotUnauthReq = request(
      { ...rbotDm, user: "U3", ts: "101.000001" },
      "test",
      "/api/slack/events",
      [{ is_bot: true, user_id: "UBUG" }],
    );
    expect(await (await acceptSlack(rbotUnauthReq, dmEnv, f.fetcher)).json())
      .toMatchObject({ action: "ignored", reason: "not_allowed" });

    // 3. RIntern DM without @mention from allowed sender U1 WITH bot authorization -> accepted & created (plus 👀 reaction when SLACK_INTERN_BOT_TOKEN set)
    const fIntern = fixture({ identity: { team_id: "T1", user_id: "UPROGRESS", bot_id: "BPROG" } });
    const internDmEnv = { ...dmEnv, SLACK_INTERN_BOT_TOKEN: "intern-bot-token" };
    const internDm = { ...root, channel: "D67890", channel_type: "im", user: "U1", text: "帮我起草一份新机型 GTM 文案" };
    expect(
      await (await fIntern.admitProgress(internDm, internDmEnv, [{ is_bot: true, user_id: "UPROGRESS" }])).json(),
    ).toMatchObject({ action: "accepted" });
    expect(fIntern.queued[0]?.body).toMatchObject({ routeId: "progress", taskType: "progress_update", mention: { type: "user", id: "UPROGRESS" } });
    expect(await (await fIntern.consume(fIntern.queued[0]!.body, internDmEnv)).json()).toMatchObject({ action: "created" });
    expect(fIntern.reactionAdds).toHaveLength(1);
    expect(fIntern.slackActors[0]).toBe("Bearer intern-bot-token");

    // 3b. Progress DM without bot authorization -> ignored
    expect(
      await (await fIntern.admitProgress({ ...internDm, ts: "101.500001" }, internDmEnv, [{ is_bot: false, user_id: "U1" }])).json(),
    ).toMatchObject({ action: "ignored" });

    // 3c. P0-2 regression: progress_update message recovered after KV miss (lost create response)
    const fRecovery = fixture();
    fRecovery.loseCreateResponse();
    await fRecovery.admitProgress(internDm, internDmEnv, [{ is_bot: true, user_id: "UPROGRESS" }]);
    expect((await fRecovery.consume(fRecovery.queued[0]!.body, internDmEnv)).status).toBe(503);
    fRecovery.restoreSearch();
    // Clear message envelope/state KV entry to force readTaskMessage() recovery from Multica issue description
    for (const k of [...fRecovery.kv.keys()]) fRecovery.kv.delete(k);
    expect(await (await fRecovery.consume(fRecovery.queued[0]!.body, internDmEnv)).json()).toMatchObject({ action: "created" });

    // 4. RIntern DM from unauthorized sender U2 -> blocked
    expect(
      await (await f.admitProgress({ ...internDm, user: "U2", ts: "102.000001" }, dmEnv, [{ is_bot: true, user_id: "UPROGRESS" }])).json(),
    ).toMatchObject({ action: "ignored", reason: "not_allowed" });

    // 5. RIntern with SLACK_PROGRESS_CHANNEL_ID=all works in any C... channel with app_mention, ignores plain message
    const anyChMention = { ...root, type: "app_mention", channel: "C99999", user: "U1", text: "<@UPROGRESS> 总结这个 thread" };
    expect(await (await f.admitProgress(anyChMention, dmEnv)).json()).toMatchObject({ action: "accepted" });
    expect(await (await f.admitProgress({ ...anyChMention, type: "message", ts: "103.000001" }, dmEnv)).json())
      .toMatchObject({ action: "ignored" });
  });
});
