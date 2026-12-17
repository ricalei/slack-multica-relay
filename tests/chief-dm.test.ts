import { describe, expect, it, vi } from "vitest";
import { auth, dm, env, fixture, mention, pr } from "./chief-fixture.js";
import { deliverReviewOrChief } from "../src/chief.js";
import { loadRelayConfig } from "../src/config.js";
import { applyResult, newItem } from "../src/chief-ledger.js";
import { card } from "../src/chief-dm.js";
vi.mock("@upstash/qstash", () => ({ Receiver: class { verify = async () => true; } }));

describe("Chief DM cards", () => {
  const url = "https://github.com/org/repo/pull/248";
  const make = (text: string) => newItem("a".repeat(64), { entryType: "pr_review", channelId: "C1",
    messageTs: "100.001", threadTs: "100.001", requesterId: "U2", manualOnly: false, text });

  it("extracts up to five unique PR targets in source order, independently of the preview", () => {
    const other = "https://github.com/a-b/c_d.js/pull/42";
    const urls = [1, 2, 3, 4].map(n => "https://github.com/org/repo/pull/" + n);
    const item = make("🐱".repeat(200) + ` PR：${url} <${other}|#99> <${url}|duplicate> ${urls.join(" ")}`);
    expect(item.prUrls).toEqual([url, other, ...urls.slice(0, 3)]);
    expect(item.summary).toBe("🐱".repeat(179) + "…");
    expect(card(item).blocks[1]).toMatchObject({ elements: [{ text: expect.stringContaining(`<${other}|🔗 PR #42>`) }] });
  });

  it("rejects lookalike domains, label URLs, noncanonical paths and partial matches", () => {
    const invalid = [url.replace("https:", "http:"), url.replace(".com", ".com.evil"),
      url.replace("org", ".."), url.replace("248", "0"), url.replace("248", "01"),
      url + "a", url + "/files", url + "?a=1", url + "#issue", url + "%20",
      "https://evil.test/?next=" + url, "https://evil.test/?list=other," + url,
      `<https://evil.test/|PR ${url}>`, `<${url}?x|PR>`];
    const item = make(invalid.join(" "));
    expect(item.prUrls).toEqual([]);
    expect(card({ ...item, prUrls: [...invalid, url + "|fake>"] }).blocks[1])
      .toMatchObject({ elements: [{ text: `<${item.permalink}|💬 查看原消息>` }] });
  });

  it("keeps the version PR in the five available slots when a release lists other changes first", async () => {
    const f = fixture();
    const others = [1, 2, 3, 4, 5].map(n => "https://github.com/org/repo/pull/" + n);
    const text = others.join("\n") + `\n• *版本 PR：* <${url}|v1.2.3>`;
    const item = newItem("a".repeat(64), { entryType: "release", channelId: "C1",
      messageTs: "100.001", threadTs: "100.001", requesterId: "U2", manualOnly: false, text });
    await f.ledger.save(item);
    expect(item.prUrls).toEqual([url, ...others.slice(0, 4)]);
    delete item.prUrls;
    expect(card(item).blocks[1]).toMatchObject({ elements: [{ text: expect.stringContaining(`<${url}|🔗 PR #248>`) }] });
  });

  it("refreshes stored PRs when the original changes without replacing a result summary", async () => {
    const f = fixture();
    const item = make(url);
    item.text = url + "1";
    item.summary = "review complete";
    await f.ledger.save(item);
    expect(await f.ledger.get(item.id)).toMatchObject({ prUrls: [url + "1"], summary: "review complete" });
  });

  it("keeps the recovery ID, escapes untrusted summaries and separates cards after the buttons", () => {
    const item = make(url);
    item.status = "running";
    item.summary = "A & B < C > D <!channel> <https://evil.test|PR #1> https://evil.test";
    expect(card(item).blocks).toMatchObject([
      { type: "section", block_id: "chief_" + item.id, text: { type: "mrkdwn", verbatim: true,
        text: "⏳ *PR 审查 · 处理中*  `auto`\nA &amp; B &lt; C &gt; D &lt;!channel&gt; &lt;https://evil.test|PR #1&gt; https://evil.test" } },
      { type: "context", elements: [{ type: "mrkdwn", text: `<${url}|🔗 PR #248> · <${item.permalink}|💬 查看原消息>` }] },
      { type: "actions" }, { type: "divider" },
    ]);
  });

  it.each([["open", "🆕"], ["running", "⏳"], ["awaiting_approval", "🟡"], ["awaiting_owner", "🟠"],
    ["done", "✅"], ["dismissed", "⚪"]] as const)("renders %s with the right controls", (status, icon) => {
    const { blocks } = card({ ...make("hello"), status });
    expect(blocks[0]).toMatchObject({ text: { text: expect.stringMatching(new RegExp("^" + icon + " ")) } });
    expect(blocks.map(b => b.type)).toEqual(status === "done" || status === "dismissed"
      ? ["section", "context", "divider"] : ["section", "context", "actions", "divider"]);
  });

  it("recovers PRs from legacy text or summary and never surfaces a blocked source", () => {
    const item = make(`<${url}|review>`);
    delete item.prUrls;
    for (const text of [item.text, "", "review"]) {
      const legacy = { ...item, text, summary: text === item.text ? "done" : url };
      expect(card(legacy).blocks[1]).toMatchObject({ elements: [{ text: expect.stringContaining(`<${url}|🔗 PR #248>`) }] });
    }
    expect(JSON.stringify(card({ ...item, blocked: true, summary: "blocked" }))).not.toContain(url);
  });

  it("distinguishes matching PR numbers and ignores unsafe or oversized stored targets", () => {
    const other = url.replace("repo", "web");
    const item = make(url);
    item.prUrls = [url, other, url, url + "1".repeat(3000)];
    item.permalink += "|fake> <https://evil.test";
    expect(card(item).blocks[1]).toMatchObject({ elements: [{
      text: `<${url}|🔗 repo PR #248> · <${other}|🔗 web PR #248>`,
    }] });
  });

  it("never promotes a URL in a truncated legacy label or an incomplete PR number", () => {
    for (const text of [`<https://example.org/|review ${url} ${"a".repeat(160)}>`,
      "a".repeat(179 - url.length) + " " + url + "?x=1"]) {
      const item = make(text);
      delete item.prUrls;
      item.summary = text.slice(0, 180);
      expect(card(item).blocks[1]).toMatchObject({ elements: [{ text: `<${item.permalink}|💬 查看原消息>` }] });
    }
  });

  it("blocks a formatted secret before dispatch and still delivers one safe DM on retries", async () => {
    const f = fixture();
    await f.admit({ ...dm, text: "token: ~REDACTED~" }, auth);
    for (let i = 0; i < 2; i++) expect((await f.consume()).status).toBe(200);
    expect(f.items()).toMatchObject([{ status: "awaiting_owner", blocked: true, text: "" }]);
    expect(f.issues).toHaveLength(0);
    expect(f.posts).toHaveLength(1);
    expect(JSON.stringify([f.slack, ...f.kv])).not.toContain("REDACTED");
  });

  it("checks the rendered callback before closing the item, including on replay", async () => {
    const f = fixture();
    await f.admit(dm, auth); await f.consume();
    const item = f.items()[0];
    const data = { id: item.id, revision: 1, issueId: item.multicaIssueId, tier: "fyi", summary: "token: `REDACTED`" };
    for (let i = 0; i < 2; i++) expect((await f.report(data)).status).toBe(200);
    expect(f.items()).toMatchObject([{ status: "awaiting_owner", blocked: true }]);
    expect(await f.ledger.listOpen()).toMatchObject([{ id: item.id, status: "awaiting_owner" }]);
    expect(f.slack.some(x => x.method === "chat.update" && x.ts === item.dmMessageTs)).toBe(true);
    expect(JSON.stringify([f.slack, ...f.kv])).not.toContain("REDACTED");
  });

  it.each(["dm", "callback"])("checks %s credentials after formatting is removed and before escaping", async path => {
    const secret = "test-only-left-01234&test-only-right-56789";
    const formatted = secret.replace("&", "~&~");
    const f = fixture({ MULTICA_API_TOKEN: secret });
    await f.admit({ ...dm, text: path === "dm" ? formatted : "task" }, auth);
    expect((await f.consume()).status).toBe(200);
    if (path === "callback") {
      const item = f.items()[0];
      const data = { id: item.id, revision: 1, issueId: item.multicaIssueId, tier: "fyi", summary: formatted };
      for (let i = 0; i < 2; i++) expect((await f.report(data)).status).toBe(200);
    } else expect(f.issues).toHaveLength(0);
    expect(f.items()).toMatchObject([{ status: "awaiting_owner", blocked: true }]);
    expect(JSON.stringify([f.slack, ...f.kv])).not.toContain("test-only-left");
  });

  it("does not expose URLs from redacted source messages", () => {
    const item = make(url + " xoxb-" + "Q".repeat(32));
    expect(item).toMatchObject({ blocked: true, text: "", prUrls: [] });
    expect(JSON.stringify(card(item))).not.toContain(url);
  });

  it("bounds escaped text and prevents code fences from spilling into the card", () => {
    const item = make("test");
    item.summary = "```" + "&".repeat(4000);
    expect(card(item).blocks[0]).toMatchObject({ text: { text: expect.stringMatching(/^🆕 .*\n(?:&amp;){1,400}…$/u) } });
  });
});

describe("ledger, callbacks and DM delivery", () => {
  it("merges only safe Chief result PRs, keeping new links visible across saves and replay", async () => {
    const f = fixture();
    const url = (n: number) => "https://github.com/org/repo/pull/" + n;
    await f.admit({ ...dm, text: "参考 " + [1, 2, 3, 4, 5].map(url).join(" ") }, auth);
    await f.consume();
    const item = f.items()[0];
    const report = { id: item.id, revision: 1, issueId: item.multicaIssueId, tier: "semi",
      summary: "已创建 " + url(6) + " " + url(9) + "?redirect=1",
      details: [url(6), "<" + url(7) + "|PR>", "<https://evil.test/|PR " + url(8) + ">",
        url(10).replace("github.com", "github.com.fake"), url(11) + "/files", url(12) + "#foo"].join(" "),
      draftReply: url(13) };
    for (let i = 0; i < 2; i++) expect((await f.report(report)).status).toBe(200);
    expect(f.items()[0].prUrls).toEqual([6, 7, 1, 2, 3].map(url));
    const links = f.slack.filter(x => x.method === "chat.update").at(-1).blocks[1].elements[0].text;
    expect(links).toContain("<" + url(6) + "|🔗 PR #6>");
    expect(links).toContain("<" + url(7) + "|🔗 PR #7>");
    expect(links).not.toContain("evil.test");
    await f.admit({ ...dm, ts: "101.001", thread_ts: item.dmMessageTs, text: "再检查" }, auth);
    await f.consume();
    expect(f.items()[0].prUrls).toEqual([6, 7, 1, 2, 3].map(url));
  });
  it("never adds links from a Router callback or a secret-blocked Chief result", async () => {
    const f = fixture();
    const summary = "https://github.com/org/other/pull/123";
    await f.admit(pr); await f.consume();
    await f.report({ issueId: "issue-0", channelId: pr.channel, messageTs: pr.ts,
      outcome: "approved", summary }, env.CHIEF_REVIEW_CALLBACK_TOKEN);
    expect(f.items()[0].prUrls).toEqual(["https://github.com/org/repo/pull/19"]);
    await f.admit(dm, auth); await f.consume();
    await f.report({ id: f.items()[1].id, revision: 1, issueId: "issue-1", tier: "semi",
      summary, details: env.CHIEF_CALLBACK_TOKEN });
    expect(f.items()[1]).toMatchObject({ blocked: true, prUrls: [] });
  });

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
