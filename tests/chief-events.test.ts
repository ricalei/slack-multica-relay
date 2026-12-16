import { describe, expect, it, vi } from "vitest";
import { acceptPersonal } from "../src/chief.js";
import { loadRelayConfig } from "../src/config.js";
import { digest } from "../src/thread-router.js";
import { auth, dm, env, eyes, fixture, mention, pr } from "./chief-fixture.js";
vi.mock("@upstash/qstash", () => ({ Receiver: class { verify = async () => true; } }));

const userAuth = { authorizations: [{ is_bot: false, user_id: "U1", team_id: "T1" }] };
const ownerKey = "chief:dm:owner:" + digest("T1:UBUG:U1");
const admitOwner = (fetcher: typeof fetch, start = Date.now()) =>
  acceptPersonal({ team_id: "T1", ...userAuth }, dm, loadRelayConfig(env), start, fetcher);

describe("signed personal ingress", () => {
  it.each([
    [{ ...eyes, user: "U2" }, {}], [{ ...eyes, reaction: "heart" }, {}], [eyes, { team_id: "T2" }],
    [{ ...eyes, item: { type: "file" } }, {}], [dm, {}], [dm, { authorizations: [{ is_bot: false, user_id: "U2" }] }],
    [{ ...dm, bot_id: "B1" }, auth], [{ ...dm, subtype: "message_changed" }, auth],
    [{ ...dm, user: "UBUG" }, auth], [{ ...dm, user: "U3" }, auth],
    [{ ...mention, channel: "D2", channel_type: "im" }, {}],
    [{ ...mention, channel: "G2", channel_type: "mpim" }, {}],
    [{ ...mention, channel: "G2" }, {}], [{ ...mention, channel_type: "mpim" }, {}],
  ])("ignores unauthorized/private input %j", async (event, extra) => {
    const f = fixture();
    expect(await (await f.admit(event, extra)).json()).toMatchObject({ action: "ignored" });
    expect(f.queue).toHaveLength(0);
    expect(f.kv.size).toBe(0);
  });
  it("resolves only the Owner's Rbot DM on user authorization and reuses the cached room", async () => {
    const f = fixture();
    for (const ts of ["100.001", "101.001"]) {
      expect(await (await f.admit({ ...dm, ts }, userAuth)).json()).toMatchObject({ action: "accepted" });
    }
    expect(f.queue).toMatchObject(["100.001", "101.001"].map(stamp =>
      ({ routeId: "chief", kind: "dm", channel: "D1", user: "U1", bot: "UBUG", stamp })));
    expect([...f.kv.keys()]).toEqual([ownerKey]);
    expect(f.slack.filter(x => x.method === "conversations.open")).toEqual([
      { method: "conversations.open", users: "U1", return_im: true },
    ]);
    expect(f.slack.filter(x => x.method === "auth.test")).toHaveLength(1);
  });
  it("never sends an Owner's other private conversation to Chief or Bug, even with a mention", async () => {
    const f = fixture();
    for (const channel of ["DOTHER", "DOTHER", "D_OTHER"]) {
      expect(await (await f.admit({ ...dm, channel, text: "<@UBUG> <@U1>" }, userAuth)).json())
        .toMatchObject({ action: "ignored" });
    }
    expect(f.queue).toEqual([]);
    expect(f.slack.filter(x => x.method === "conversations.open")).toHaveLength(1);
  });
  it("requires bot authorization for allowlisted support senders and keeps both fast paths free of lookups", async () => {
    const f = fixture();
    const support = { ...dm, user: "U2", text: "<@UBUG> <@U1>" };
    expect(await (await f.admit(support, userAuth)).json()).toEqual({ action: "ignored" });
    await f.admit(support, auth);
    await f.admit(dm, { authorizations: [...userAuth.authorizations, ...auth.authorizations] });
    expect(f.queue.map(job => job.routeId)).toEqual(["bug", "chief"]);
    expect(f.slack).toEqual([]);
    expect(f.kv.size).toBe(0);
  });
  it("validates the sender, message, channel and team before any lookup", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const body = { team_id: "T1", ...userAuth };
    const c = loadRelayConfig({ ...env, SLACK_BLOCKED_CHANNEL_IDS: "DBLOCKED" });
    for (const overrides of [{ user: "U2" }, { type: "app_mention" }, { channel_type: "mpim" },
      { ts: "bad" }, { thread_ts: "bad" }, { subtype: "message_changed" }, { bot_id: "B1" }, { channel: "DBLOCKED" }]) {
      const response = await acceptPersonal(body, { ...dm, ...overrides }, c, Date.now(), fetcher);
      expect(await response?.json()).toEqual({ action: "ignored" });
    }
    for (const overrides of [{ team_id: "T2" }, { authorizations: [{ is_bot: false, user_id: "U1", team_id: "T2" }] },
      { authorizations: [{ user_id: "U1" }] }, { authorizations: [{ is_bot: true, user_id: "U1" }] }]) {
      expect(await (await acceptPersonal({ ...body, ...overrides }, dm, c, Date.now(), fetcher))?.json())
        .toEqual({ action: "ignored" });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("uses a 24h TTL and rejects malformed or substituted cache values", async () => {
    const f = fixture();
    const fetcher = vi.fn(f.fetcher);
    await admitOwner(fetcher);
    const commands = fetcher.mock.calls.filter(([url]) => String(url).startsWith("https://kv.test"))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(commands).toEqual([["GET", ownerKey], ["SET", ownerKey, f.kv.get(ownerKey), "EX", "86400"]]);
    for (const invalid of ["C1", "D1", f.kv.get(ownerKey)!.replace("D1", "D2")]) {
      f.kv.set(ownerKey, invalid);
      expect(await (await f.admit({ ...dm, channel: invalid.startsWith("D2") ? "D2" : "D1" }, userAuth)).json())
        .toEqual({ action: "ignored" });
    }
    expect(f.queue).toHaveLength(1);
    expect(f.slack.filter(x => x.method === "conversations.open")).toHaveLength(1);
  });
  it("aborts a hanging conversations.open within the remaining lookup budget", async () => {
    const f = fixture();
    let aborted = false;
    const response = await admitOwner(async (url, init) => {
      if (!String(url).endsWith("/conversations.open")) return f.fetcher(url, init);
      return new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener("abort", () => {
          aborted = true;
          reject(init!.signal!.reason);
        }, { once: true });
      });
    }, Date.now() - 1300);
    expect(aborted).toBe(true);
    expect(await response?.json()).toEqual({ action: "ignored" });
    expect(f.queue).toEqual([]);
    expect(f.kv.size).toBe(0);
  }, 1000);
  it.each(["open rejected", "bad channel", "bad peer", "bad bot", "redis read", "redis write", "invalid read", "missing ack"])
    ("fails closed on %s", async failure => {
      const f = fixture();
      if (failure === "bad peer") f.state.dmUser = "U2";
      if (failure === "bad bot") f.state.bot = "UWRONG";
      let failed = false;
      const response = await admitOwner(async (url, init) => {
        if (String(url).endsWith("/conversations.open") && ["open rejected", "bad channel"].includes(failure)) {
          failed = true;
          if (failure === "bad channel") return Response.json({ ok: true, channel: { id: "C1", user: "U1" } });
          return Response.json({ ok: false });
        }
        if (String(url).startsWith("https://kv.test")) {
          const read = JSON.parse(String(init?.body))[0] === "GET";
          if (read ? failure === "invalid read" : failure === "missing ack") {
            failed = true;
            return Response.json({});
          }
          if (read ? failure === "redis read" : failure === "redis write") {
            failed = true;
            return Response.json({ error: "unavailable" });
          }
        }
        return f.fetcher(url, init);
      });
      if (failure === "bad peer" || failure === "bad bot") expect(f.slack.length).toBeGreaterThan(0);
      else expect(failed).toBe(true);
      expect(await response?.json()).toEqual({ action: "ignored" });
      expect(f.queue).toEqual([]);
      expect(f.kv.size).toBe(0);
    });
  it("rechecks signature, owner, team, route, disable switch and DM policy", async () => {
    const f = fixture();
    expect((await f.admit(dm, auth, "bad")).status).toBe(401);
    await f.admit(dm, auth);
    for (const override of [{ user: "U2" }, { teamId: "T2" }, { target: "old" }, { bot: "UWRONG" }, { channel: "G1" }])
      expect(await (await f.consume({ ...f.queue[0], ...override })).json()).toEqual({ action: "ignored" });
    await f.consume(f.queue[0], { CHIEF_LEDGER_ENABLED: "false" });
    await f.admit(mention);
    await f.consume(f.queue[1], { CHIEF_LEDGER_ENABLED: "false" });
    await f.consume({ ...f.queue[1], channelId: "D2" });
    await f.consume({ ...f.queue[1], channelType: "mpim" });
    expect(f.kv.size).toBe(0);
  });
  it("keeps the old authorized support DM, explicit channel bug and flag-off paths isolated", async () => {
    const f = fixture();
    await f.admit({ ...dm, user: "U2" }, auth);
    await f.admit({ ...mention, text: "<@UBUG> <@U1> 修复" });
    for (const job of f.queue) {
      expect(job.routeId).toBe("bug");
      await f.consume(job);
    }
    expect(f.issues.map(x => x.assignee_id)).toEqual(["bug-agent", "bug-agent"]);
    expect(f.items()).toHaveLength(0);
    const off = fixture({ CHIEF_LEDGER_ENABLED: "false" });
    await off.admit(eyes);
    await off.admit(dm, auth);
    expect(off.queue.map(x => x.routeId)).toEqual(["bug"]);
  });
  it.each([[dm, auth, "dm"], [eyes, {}, "eyes"], [mention, {}, "mention"],
    [{ ...mention, channel: "G2", channel_type: "group", text: "<!subteam^S1> 问题" }, {}, "mention"]])
    ("routes %j to the private project once", async (event, extra, entryType) => {
      const f = fixture();
      await f.admit(event, extra);
      expect((await f.consume()).status).toBe(200);
      expect((await f.consume()).status).toBe(200);
      expect(f.items()).toMatchObject([{ entryType, status: "running", tier: "semi" }]);
      expect(f.issues).toMatchObject([{ assignee_id: "chief", project_id: "private", workspace_id: "personal" }]);
      expect(f.posts).toMatchObject([{ channel: "D1" }]);
      expect(f.slack.filter(x => x.method === "reactions.add")).toEqual([]);
      expect([...f.kv.keys()].every(k => k.startsWith("chief:ledger:"))).toBe(true);
      if (entryType === "eyes") expect(f.items()[0]).toMatchObject({ requesterId: "U2", threadTs: "90.001" });
    });
  it("keeps external senders, guests and untrusted reacted bots manual", async () => {
    for (const kind of ["shared", "guest", "bot"]) {
      const f = fixture();
      f.state.member = kind !== "guest";
      f.state.original.bot_id = "BUNKNOWN";
      await f.admit(kind === "bot" ? eyes : pr, { is_ext_shared_channel: kind === "shared" });
      await f.consume();
      expect(f.items()).toMatchObject([{ tier: "manual", status: "awaiting_owner" }]);
      expect(f.issues).toHaveLength(0);
    }
  });
  it("never turns an Owner reaction on a denylisted author into a dispatch", async () => {
    for (const cfg of [{ SLACK_BLOCKED_SENDER_IDS: "U2" }, { SLACK_BLOCKED_BOT_IDS: "BNO" }, { SLACK_BLOCKED_APP_IDS: "ANO" }]) {
      const f = fixture(cfg);
      if (!cfg.SLACK_BLOCKED_SENDER_IDS) f.state.original = { ...mention, bot_id: "BNO", app_id: "ANO" };
      await f.admit(eyes); await f.consume();
      expect(f.issues).toHaveLength(0);
      expect(f.items()).toHaveLength(0);
    }
  });
  it.each([false, true])("keeps one Router issue for eyes-first PR, archived=%s", async archived => {
    const f = fixture();
    f.state.original = pr;
    await f.admit({ ...eyes, item: { ...eyes.item, channel: "C1" } }); await f.consume();
    if (archived) {
      const item = f.items()[0];
      await f.click({ type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "D1" },
        message: { ts: item.dmMessageTs }, actions: [{ action_id: "chief_item_dismiss", value: item.id + ":1" }] });
      await f.consume();
    }
    await f.admit(pr); await f.consume(); await f.consume();
    expect(f.issues.map(x => x.assignee_id)).toEqual(["review-agent"]);
    expect(f.posts).toHaveLength(1);
    expect(f.items()).toMatchObject([{ status: archived ? "dismissed" : "running", multicaIssueId: "issue-0" }]);
  });
  it("does not hold ordinary mentioned replies for a nonexistent Review", async () => {
    const f = fixture();
    f.state.original = { ...mention, thread_ts: "90.001" };
    await f.admit({ ...eyes, item: { ...eyes.item, channel: "C1" } }); await f.consume();
    await f.admit(f.state.original); await f.consume();
    expect(f.issues.map(i => i.assignee_id)).toEqual(["chief"]);
    expect(f.posts).toHaveLength(1);
  });
  it("leaves the pre-existing explicit team request in a group DM outside the personal ledger", async () => {
    const f = fixture();
    await f.admit({ ...mention, text: "<@UBUG> support", channel: "G2", channel_type: "mpim" });
    expect(f.queue.map(x => x.routeId)).toEqual(["bug"]);
    await f.consume();
    expect(f.items()).toEqual([]);
  });
  it("does not redispatch a mention when the Owner reaction arrives first", async () => {
    const f = fixture();
    f.state.original = mention;
    await f.admit({ ...eyes, item: { ...eyes.item, channel: "C1" } });
    await f.consume();
    await f.admit(mention); await f.consume();
    expect(f.posts).toHaveLength(1);
    expect(f.items()).toHaveLength(1);
    expect(f.issues).toHaveLength(1);
  });
  it("reuses the Router mapping for re-review and ignores the Router's own eyes echo", async () => {
    const f = fixture();
    await f.admit(pr);
    await f.consume();
    await f.consume();
    await f.admit({ ...eyes, item: { type: "message", channel: pr.channel, ts: pr.ts } });
    await f.consume();
    await f.admit({ ...mention, text: "<@U1> again", ts: "101.001", thread_ts: pr.ts });
    expect((await f.consume()).status).toBe(200);
    expect(f.issues).toMatchObject([{ assignee_id: "review-agent" }]);
    expect(f.comments).toHaveLength(1);
    expect(f.items().map(i => i.entryType)).toEqual(["pr_review", "pr_review"]);
    expect(f.items().map(i => i.multicaIssueId)).toEqual(["issue-0", "issue-0"]);
    const result = { channelId: "C1", messageTs: pr.ts, issueId: "issue-0", outcome: "approved", summary: "approved" };
    expect((await f.report(result, env.CHIEF_REVIEW_CALLBACK_TOKEN)).status).toBe(200);
    expect(f.items().map(i => i.status)).toEqual(["done", "running"]);
    await f.report({ ...result, messageTs: "101.001", outcome: "blocked" }, env.CHIEF_REVIEW_CALLBACK_TOKEN);
    expect(f.items().map(i => i.status)).toEqual(["done", "awaiting_owner"]);
  });
  it("routes a validated release to Router and closes only after its report", async () => {
    const f = fixture({ SLACK_RELEASE_APPROVAL_CHANNEL_ID: "C1", SLACK_RELEASE_APPROVAL_BOT_ID: "B1",
      SLACK_RELEASE_APPROVAL_APP_ID: "A1" });
    const url = "https://github.com/org/repo/pull/1";
    const text = ["*RELEASE APPROVAL REQUIRED* <@U1>", "```", "┌──────────┐", "│ VERSION   v1.2.3 │",
      "├──────────┤", "│ STATUS WAITING FOR APPROVAL │", "└──────────┘", "```", "", `版本 PR： <${url}|v1.2.3>`].join("\n");
    await f.admit({ ...mention, app_id: "A1", bot_id: "B1", text });
    expect((await f.consume()).status).toBe(200);
    expect(f.items()).toMatchObject([{ entryType: "release", executor: "review", tier: "auto", status: "running",
      text, prUrls: [url], summary: "RELEASE APPROVAL REQUIRED\nVERSION v1.2.3\nSTATUS WAITING FOR APPROVAL\n版本 PR： v1.2.3" }]);
    await f.report({ issueId: "issue-0", channelId: "C1", messageTs: mention.ts,
      outcome: "approved", summary: "approved" }, env.CHIEF_REVIEW_CALLBACK_TOKEN);
    expect(f.items()[0].status).toBe("done");
    expect(f.slack.filter(x => x.method === "chat.update").at(-1).blocks[1].elements[0].text).toContain(`<${url}|🔗 PR #1>`);
  });
  it("holds untrusted bot mentions for the owner and honors deny lists", async () => {
    const f = fixture({ SLACK_BLOCKED_BOT_IDS: "BNO" });
    await f.admit({ ...mention, bot_id: "BNO" });
    await f.admit({ ...mention, bot_id: "BOTHER", app_id: "A1" });
    expect(f.queue).toHaveLength(1);
    await f.consume();
    expect(f.items()).toMatchObject([{ tier: "manual", status: "awaiting_owner" }]);
    expect(f.issues).toEqual([]);
  });
  it("keeps a durable visible item when dispatch fails", async () => {
    const f = fixture();
    f.state.loseIssue = true;
    await f.admit(mention);
    expect((await f.consume()).status).toBe(503);
    expect(f.posts).toHaveLength(1);
    expect(await f.ledger.listOpen()).toMatchObject([{ status: "open" }]);
  });
  it("recovers ambiguous issue creation by marker without a second write", async () => {
    const f = fixture();
    f.state.loseIssue = true;
    await f.admit(dm, auth);
    expect((await f.consume()).status).toBe(503);
    expect((await f.consume()).status).toBe(200);
    expect(f.issues).toHaveLength(1);
    expect(f.items()[0].status).toBe("running");
  });
});
