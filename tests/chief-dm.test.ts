import { describe, expect, it, vi } from "vitest";
import { auth, dm, env, fixture, mention, pr } from "./chief-fixture.js";
import { deliverReviewOrChief } from "../src/chief.js";
import { loadRelayConfig } from "../src/config.js";
import { applyResult, newItem } from "../src/chief-ledger.js";
vi.mock("@upstash/qstash", () => ({ Receiver: class { verify = async () => true; } }));

describe("ledger, callbacks and DM delivery", () => {
  it("hard-limits tiers independently of the callback parser", () => {
    for (const manualOnly of [true, false]) {
      const item = newItem("id", { entryType: "mention", channelId: "C1", messageTs: "1.0", threadTs: "1.0",
        text: "task", requesterId: "U2", manualOnly });
      item.status = "running";
      applyResult(item, { tier: manualOnly ? "fyi" : "auto", summary: "test" });
      expect(item).toMatchObject({ tier: "manual", status: "awaiting_owner" });
    }
  });
  it("serializes competing updates and never lets another holder release the lock", async () => {
    const f = fixture();
    await f.ledger.locked("same", async () => {
      await expect(f.ledger.locked("same", async () => {})).rejects.toThrow("thread_lock_busy");
      expect(f.kv.size).toBe(1);
    });
    expect(f.kv.size).toBe(0);
  });
  it("creates a single root, updates in place and sends a draft only in its thread", async () => {
    const f = fixture();
    await f.admit(mention);
    await f.consume();
    const item = f.items()[0];
    const data = { id: item.id, revision: 1, issueId: item.multicaIssueId, tier: "semi",
      draftReply: "<!channel> 请查收", details: "依据", summary: "请确认", channel: "CBAD", thread_ts: "1.0" };
    for (let i = 0; i < 2; i++) expect((await f.report(data)).status).toBe(200);
    expect(f.posts).toHaveLength(2);
    expect(f.posts[0].thread_ts).toBeUndefined();
    expect(f.posts[1]).toMatchObject({ channel: "D1", thread_ts: item.dmMessageTs });
    expect(f.posts[1].blocks[0].text).toMatchObject({ type: "plain_text", text: expect.stringContaining("请查收") });
    expect(f.slack.filter(x => x.method === "chat.update").every(x => x.channel === "D1" && x.ts === item.dmMessageTs)).toBe(true);
    expect(f.items()[0]).toMatchObject({ status: "awaiting_approval", tier: "semi" });
    expect(await (await f.report()).json()).toMatchObject({ items: [{ id: item.id, status: "awaiting_approval" }] });
    expect((await f.report({ ...data, tier: "fyi" })).status).toBe(409);
  });
  it("refuses wrong credentials, role, issue, revision and agent before effects", async () => {
    const f = fixture();
    await f.admit(dm, auth); await f.consume();
    const data = { id: f.items()[0].id, revision: 1, issueId: "issue-0", tier: "semi", summary: "check" };
    expect((await f.report(data, "bad")).status).toBe(401);
    expect((await f.report(undefined, env.CHIEF_REVIEW_CALLBACK_TOKEN)).status).toBe(403);
    expect((await f.report(data, env.CHIEF_REVIEW_CALLBACK_TOKEN)).status).toBe(400);
    expect((await f.report({ ...data, tier: "auto" })).status).toBe(400);
    expect((await f.report({ ...data, revision: 2 })).status).toBe(409);
    expect((await f.report({ ...data, issueId: "wrong" })).status).toBe(409);
    f.issues[0].assignee_id = "bug-agent";
    expect((await f.report(data)).status).toBe(503);
    expect(f.items()[0].status).toBe("running");
    expect(f.posts).toHaveLength(1);
  });
  it("archives the matching active review after a confirmed Router cancellation", async () => {
    const f = fixture();
    await f.admit(pr); await f.consume();
    const event = { ...f.queue[0], messageTs: "101.000", operation: "cancel" };
    for (let i = 0; i < 2; i++) await deliverReviewOrChief(event, loadRelayConfig(f.cfg), f.fetcher,
      async () => ({ action: "cancelled", issueId: "issue-0" }));
    expect(f.items()[0].status).toBe("dismissed");
    expect(f.posts).toHaveLength(1);
    expect(await f.ledger.listOpen()).toEqual([]);
  });
  it("does not reuse a denied Review context for later ordinary mentions", async () => {
    const f = fixture();
    f.state.original = pr;
    await f.admit(pr); await f.consume();
    await f.report({ channelId: "C1", messageTs: pr.ts, issueId: "issue-0", outcome: "not_review",
      summary: "非审查" }, env.CHIEF_REVIEW_CALLBACK_TOKEN);
    await f.admit({ ...mention, thread_ts: pr.ts, ts: "103.001" }); await f.consume();
    expect(f.comments).toHaveLength(0);
    expect(f.issues.map(i => i.assignee_id)).toEqual(["review-agent", "chief", "chief"]);
  });
  it("blocks unprefixed configured secrets in callbacks, notes, cards, issues and the open index", async () => {
    const f = fixture();
    const token = env.CHIEF_REVIEW_CALLBACK_TOKEN;
    await f.admit(pr); await f.consume();
    const response = await f.report({ channelId: "C1", messageTs: pr.ts, issueId: "issue-0", outcome: "blocked",
      summary: "误贴 " + token }, token);
    expect(await response.json()).toMatchObject({ blocked: true });
    await f.admit({ ...dm, text: token }, auth); await f.consume();
    expect(JSON.stringify([f.queue, f.slack, [...f.kv], f.issues, await (await f.report()).json()])).not.toContain(token);
  });
  it("bridges a Router-verified non-review to Chief, never approves it", async () => {
    const f = fixture();
    await f.admit(pr); await f.consume();
    const report = { channelId: "C1", messageTs: pr.ts, issueId: "issue-0", outcome: "not_review", summary: "问题" };
    await f.report(report, env.CHIEF_REVIEW_CALLBACK_TOKEN);
    expect(f.issues.map(i => i.assignee_id)).toEqual(["review-agent", "chief"]);
    expect(f.items()[0]).toMatchObject({ executor: "chief", status: "running", tier: "semi", revision: 2 });
    expect((await f.report({ ...report, outcome: "approved" }, env.CHIEF_REVIEW_CALLBACK_TOKEN)).status).toBe(409);
  });
  it.each(["summary", "draftReply", "details"])("blocks credentials in %s without leaking to KV, logs or Slack", async field => {
    const f = fixture();
    await f.admit(dm, auth); await f.consume();
    const token = "xoxb-" + "Q".repeat(32);
    const logger = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await f.report({ id: f.items()[0].id, revision: 1, issueId: "issue-0", tier: "semi",
        summary: "safe", [field]: token });
      expect(await response.json()).toMatchObject({ blocked: true, status: "awaiting_owner" });
      expect(JSON.stringify([f.slack, [...f.kv], logger.mock.calls])).not.toContain(token);
      expect(f.items()[0].summary).toContain("拦截");
      expect(f.posts).toHaveLength(1);
    } finally { logger.mockRestore(); }
  });
  it("keeps blocked source text out of Multica and the card", async () => {
    const f = fixture();
    const text = "ghp_" + "A".repeat(36);
    await f.admit({ ...dm, text }, auth); await f.consume();
    expect(f.issues).toEqual([]);
    expect(f.items()[0].blocked).toBe(true);
    expect(JSON.stringify([f.slack, f.queue, [...f.kv]])).not.toContain(text);
  });
  it.each(["bot", "dmUser"] as const)("rejects mismatched %s identity", async key => {
    const f = fixture();
    f.state[key] = "UOTHER";
    await f.admit(mention);
    expect((await f.consume()).status).toBe(503);
    expect(f.posts).toHaveLength(0);
  });
  it("recovers lost acknowledgements for the main card and draft", async () => {
    const f = fixture();
    f.state.loseCard = true;
    await f.admit(dm, auth);
    expect((await f.consume()).status).toBe(503);
    expect((await f.consume()).status).toBe(200);
    expect(f.posts).toHaveLength(1);
    f.state.loseCard = true;
    const data = { id: f.items()[0].id, revision: 1, issueId: "issue-0", tier: "fyi", summary: "知会", details: "详情" };
    expect((await f.report(data)).status).toBe(503);
    expect((await f.report(data)).status).toBe(200);
    expect(f.posts).toHaveLength(2);
    expect(await f.ledger.listOpen()).toEqual([]);
  });
});
