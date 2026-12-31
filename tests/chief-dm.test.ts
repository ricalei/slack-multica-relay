import { describe, expect, it, vi } from "vitest";
import { auth, dm, env, fixture, mention, pr } from "./chief-fixture.js";
import { deliverReviewOrChief } from "../src/chief.js";
import { loadRelayConfig } from "../src/config.js";
import { ChiefLedger, applyAction, applyResult, newItem } from "../src/chief-ledger.js";
import { card, formatDetailMrkdwn, setThreadStatus, splitDetail, syncCard } from "../src/chief-dm.js";
import { digest } from "../src/thread-router.js";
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
    expect(f.posts[1].blocks[0].text).toMatchObject({ type: "mrkdwn", verbatim: true, text: expect.stringContaining("&lt;!channel&gt; 请查收") });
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

describe("Chief thread status", () => {
  const method = "assistant.threads.setStatus";
  it("bounds rotation, clears explicitly, and never logs the Slack response, thrown error or a credential", async () => {
    const f = fixture(), c = loadRelayConfig(f.cfg);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await setThreadStatus(c, "D1", "1.001", "正在分析", Array(12).fill("猫🐱".repeat(90)), f.fetcher);
      expect(f.slack[0]).toMatchObject({ method, channel_id: "D1", thread_ts: "1.001", status: "正在分析" });
      expect(f.slack[0].loading_messages).toHaveLength(10);
      expect(f.slack[0].loading_messages[0].length).toBeLessThanOrEqual(120);
      await setThreadStatus(c, "D1", "1.001", "", undefined, f.fetcher);
      expect(f.slack[1]).toEqual({ method, channel_id: "D1", thread_ts: "1.001", status: "" });
      await setThreadStatus(c, "D1", "1.001", "ok", [env.CHIEF_CALLBACK_TOKEN], f.fetcher);
      await setThreadStatus(c, "D1", "1.001", "ok", [], async () =>
        Response.json({ ok: false, error: "missing_scope", detail: env.CHIEF_CALLBACK_TOKEN }));
      await setThreadStatus(c, "D1", "1.001", "ok", [], async () => { throw new Error(env.CHIEF_CALLBACK_TOKEN); });
      expect(warn.mock.calls).toEqual(Array(3).fill(["chief_thread_status_failed"]));
      expect(f.slack).toHaveLength(2);
    } finally { warn.mockRestore(); }
  });

  it("refreshes one running card without changing the business receipt, then clears on completion", async () => {
    const f = fixture({ MULTICA_API_BASE_URL: "https://multica.devops.moego.dev" });
    await f.admit(dm, auth); await f.consume();
    const item = f.items()[0];
    expect(f.slack.at(-1)).toMatchObject({ method, thread_ts: item.dmMessageTs, loading_messages: expect.any(Array) });
    const link = "<https://multica.devops.moego.dev/rica/issues/issue-0|📋 查看实时日志>";
    expect(JSON.stringify(f.posts[0])).toContain(link);
    expect(JSON.stringify(f.posts[0])).toContain("chief_item_status");
    expect(JSON.stringify(card(item, loadRelayConfig(env)))).not.toContain("查看实时日志");
    expect(JSON.stringify(card({ ...item, multicaIssueId: "../evil" }, loadRelayConfig(f.cfg)))).not.toContain("查看实时日志");
    const identity = { id: item.id, issueId: item.multicaIssueId, revision: 1 };
    const progress = { ...identity, kind: "progress", status: "正在跑单测", loadingMessages: ["编译", "检查"] };
    expect(await (await f.report(progress)).json()).toEqual({ accepted: true, status: "running", blocked: false });
    const { progressStage, progressAt, ...rest } = f.items()[0];
    expect(rest).toEqual(item);
    expect(progressStage).toBe(progress.status);
    expect(f.slack.at(-1)).toMatchObject({ method, status: progress.status, loading_messages: progress.loadingMessages });
    const clock = new Date(Date.parse(progressAt!) + 8 * 3600000).toISOString().slice(11, 16);
    expect(f.slack.filter(s => s.method === "chat.update").at(-1).blocks[0].text.text).toContain(progress.status + " · " + clock);
    expect(f.posts).toHaveLength(1);
    expect((await f.report({ ...identity, tier: "semi", summary: "完成" })).status).toBe(200);
    expect(f.items()[0].progressAt).toBeUndefined();
    expect(f.items()[0].progressStage).toBeUndefined();
    expect(f.slack.filter(s => s.method === method).at(-1).status).toBe("");
    expect(JSON.stringify(card(f.items()[0]))).not.toContain("chief_item_status");
    expect((await f.report(progress)).status).toBe(409);
    await f.admit({ ...dm, ts: "502.001", thread_ts: item.dmMessageTs, text: "继续" }, auth); await f.consume();
    expect(f.slack.at(-1)).toMatchObject({ method, loading_messages: expect.any(Array) });
    expect((await f.report(progress)).status).toBe(409);
  });

  it("distinguishes an unacknowledged initial creation from a stale round and rechecks assignment on every stage", async () => {
    const f = fixture();
    f.state.loseIssue = true;
    await f.admit(dm, auth); await f.consume();
    const stage = { kind: "progress", id: f.items()[0].id, revision: 1, issueId: "issue-0", status: "检查" };
    const pending = await f.report(stage);
    expect(pending.status).toBe(409);
    expect(pending.headers.get("x-chief-delivery")).toBe("pending");
    expect((await f.report({ ...stage, revision: 2 })).headers.get("x-chief-delivery")).toBeNull();
    expect(f.items()[0].progressAt).toBeUndefined();
    await f.consume();
    expect((await f.report(stage)).status).toBe(200);
    f.issues[0].assignee_id = "other";
    const before = JSON.stringify([f.slack, [...f.kv]]);
    expect((await f.report({ ...stage, status: "已转派" })).status).toBe(409);
    expect(JSON.stringify([f.slack, [...f.kv]])).toBe(before);
  });
  it("rejects wrong identities, review tokens, unsafe or oversized stages before Slack or ledger writes", async () => {
    const f = fixture();
    await f.admit(dm, auth); await f.consume();
    const stage = { kind: "progress", id: f.items()[0].id, revision: 1, issueId: "issue-0", status: "检查" };
    const before = JSON.stringify([f.slack, [...f.kv]]);
    expect((await f.report(stage, "bad")).status).toBe(401);
    expect((await f.report(stage, env.CHIEF_REVIEW_CALLBACK_TOKEN)).status).toBe(403);
    for (const override of [{ revision: 2 }, { issueId: "other" }, { id: "d".repeat(64) }])
      expect((await f.report({ ...stage, ...override })).status).toBe(409);
    for (const override of [{ status: "" }, { status: "ok\nnext" }, { status: "x".repeat(121) }, { status: env.CHIEF_CALLBACK_TOKEN },
      { status: "token: *REDACTED*" }, { revision: "1" }, { loadingMessages: [] }, { loadingMessages: [null] },
      { loadingMessages: [env.CHIEF_REVIEW_CALLBACK_TOKEN] }, { loadingMessages: Array(11).fill("a") }, { loadingMessages: ["x".repeat(121)] }])
      expect((await f.report({ ...stage, ...override })).status).toBe(400);
    expect(JSON.stringify([f.slack, [...f.kv]])).toBe(before);
  });
});

describe("Chief rich detail", () => {
  const c = loadRelayConfig(env);
  const site = "https://qa-7.ricalei0617.chatgpt.site";
  const report = `<${site}|📊 验收报告>`;
  const prUrl = "https://github.com/ricalei/demo/pull/17";
  function delivered(summary: string, details?: string) {
    const item = newItem("a".repeat(64), { entryType: "dm", channelId: "D1", messageTs: "1.001",
      threadTs: "1.001", requesterId: "U1", manualOnly: false, text: "task" });
    item.status = "running";
    applyResult(item, { summary, details, tier: "semi" }, c);
    item.resultHash = "result";
    return item;
  }
  it("uses the first valid report from summary then details, with a friendly default or a Markdown label", () => {
    const path = site + "/cases#c1";
    expect(formatDetailMrkdwn(`${site}。 [用例](${path})`, c)).toBe(`${report}。 <${path}|用例>`);
    const relative = `[旧 ${path} 报告](docs/old)`;
    expect(formatDetailMrkdwn(relative, c)).toBe(relative);
    const details = `${relative} \`${path}\` <https://evil.test|报告 ${path}> [a|b](${path}) [报告](${site}) ${path}`;
    const item = delivered("ok", details);
    expect(card(item, c).blocks[1]).toMatchObject({
      elements: [{ text: `${report} · <${item.permalink}|💬 查看原消息>` }],
    });
    expect(card(delivered(path, details)).blocks[1]).toMatchObject({
      elements: [{ text: `<${path}|📊 验收报告> · <${item.permalink}|💬 查看原消息>` }],
    });
    for (const valid of [site.replace("qa-7", "x"), site.replace("qa-7", "x".repeat(63)), site + "/" + "x".repeat(239 - site.length)])
      expect(formatDetailMrkdwn(valid, c)).toBe(`<${valid}|📊 验收报告>`);
  });
  it("never promotes lookalikes, credentials, invalid labels or traversal to report links", () => {
    for (const url of ["https://evil-ricalei0617.chatgpt.site.attacker.com", "https://other.chatgpt.site",
      "https://ricalei0617.chatgpt.site", site + ".evil", site.replace("https:", "http:"),
      ...["x.y", "-x", "x-", "a_b", "x".repeat(64), "user@x"].map(x => site.replace("qa-7", x)),
      site + "@evil.test", site + ":443", site + ":80/", site + "/../path", site + "/path/..",
      site + "/%2e%2E/x", site + "/%252e%252e/x", site + "/x?sig=x", site + "/?X-Amz-Signature=x",
      site + "?%61uth=x", site + "?a=1&token=x", site + "#password=x", site + "/" + "x".repeat(240 - site.length)]) {
      const target = `${url} [查看](${url})`;
      expect(formatDetailMrkdwn(target, c), url).not.toContain("<");
      const item = delivered(target, target);
      expect(JSON.stringify(card(item, c).blocks[1]), url).not.toContain("验收报告");
      expect(JSON.stringify(card({ ...item, reportUrl: url }, c).blocks[1]), url).not.toContain("验收报告");
    }
  });
  it("keeps only a Chief result's report, retaining it on close but dropping it on a new round", async () => {
    const f = fixture();
    await f.admit({ ...dm, text: `<https://example.org|${site}>` }, auth); await f.consume();
    expect(f.items()[0].summary).toBe(site);
    expect(JSON.stringify(f.posts[0].blocks[1])).not.toContain(report);
    await f.admit(pr); await f.consume();
    const transfer = { channelId: pr.channel, messageTs: pr.ts, issueId: "issue-1", outcome: "not_review", summary: site, details: site };
    expect((await f.report(transfer, env.CHIEF_REVIEW_CALLBACK_TOKEN)).status).toBe(200);
    expect(JSON.stringify(f.slack.filter(x => x.method === "chat.update").at(-1).blocks[1])).not.toContain(report);
    const handedOff = f.items()[1];
    expect(f.posts.filter(x => x.thread_ts === handedOff.dmMessageTs)).toHaveLength(0);
    const chief = { id: handedOff.id, revision: handedOff.revision, issueId: handedOff.multicaIssueId,
      tier: "semi", summary: "已验收", details: site };
    expect((await f.report(chief)).status).toBe(200);
    const replies = f.posts.filter(x => x.thread_ts === handedOff.dmMessageTs);
    expect(replies).toHaveLength(1);
    expect(replies[0].blocks.at(-1).elements[0].text).toContain(report);
    applyAction(handedOff, "dismiss", "dismiss");
    expect(JSON.stringify(card(handedOff, c).blocks[1])).not.toContain(report);
    const data = { id: f.items()[0].id, revision: 1, issueId: "issue-0", tier: "semi", summary: site };
    expect((await f.report(data)).status).toBe(200);
    const item = f.items()[0];
    expect(item.reportUrl).toBe(site);
    applyAction(item, "done", "close");
    expect(JSON.stringify(card(item, c).blocks[1])).toContain(report);
    const next = f.items()[0];
    applyAction(next, "revise", "follow-up", "继续");
    expect(next.reportUrl).toBeUndefined();
    expect(JSON.stringify(card(next, c).blocks[1])).not.toContain(report);
  });
  it("shares the four links with the thread footer and recovers a lost reply by its original first block", async () => {
    const f = fixture({ MULTICA_API_BASE_URL: "https://multica.devops.moego.dev" });
    await f.admit(dm, auth); await f.consume();
    const item = f.items()[0];
    const details = `${prUrl}\n${site}\n${site}/second`;
    const data = { id: item.id, revision: 1, issueId: item.multicaIssueId, tier: "semi", summary: "已交付", details };
    f.state.loseCard = true;
    expect((await f.report(data)).status).toBe(503);
    const key = "detail_" + digest([item.id, item.revision, details].join(":"));
    expect(f.posts[1].blocks[0]).toMatchObject({ block_id: key, text: { text: expect.stringContaining(report) } });
    const footer = { type: "context", elements: [{ type: "mrkdwn", verbatim: true,
      text: `<${prUrl}|🔗 PR #17> · ${report} · <https://multica.devops.moego.dev/rica/issues/issue-0|📋 查看实时日志> · <${item.permalink}|💬 查看原消息>` }] };
    expect(f.posts[1].blocks.at(-1)).toEqual(footer);
    expect(f.slack.filter(x => x.method === "chat.update").at(-1).blocks[1]).toEqual(footer);
    for (let i = 0; i < 2; i++) expect((await f.report(data)).status).toBe(200);
    expect(f.posts).toHaveLength(2);
    expect(f.items()[0].postedDetail).toBe(key);
  });
  it.each(["旧", "旧 [QA]"])("skips %s labels on signed targets and keeps the following report", async label => {
    const f = fixture();
    await f.admit(dm, auth); await f.consume();
    const item = f.items()[0];
    const details = `[${label} ${site}/old 报告](https://sentry.io/x?sig=private-sig) ${site}\n${site}/second`;
    expect((await f.report({ id: item.id, revision: 1, issueId: item.multicaIssueId, tier: "semi",
      summary: "本轮验收", details })).status).toBe(200);
    expect(f.items()[0].reportUrl).toBe(site);
    expect(f.posts[1].blocks[0].text.text).not.toContain(`<${site}/old|`);
    expect(f.posts[1].blocks.at(-1).elements[0].text).toContain(report);
    expect(JSON.stringify([f.slack, [...f.kv]])).not.toContain("private-sig");
  });
  it("does not surface PRs or reports from blocked results, even if stored links remain", async () => {
    const f = fixture();
    await f.admit({ ...dm, text: prUrl }, auth); await f.consume();
    const item = f.items()[0];
    const data = { id: item.id, revision: 1, issueId: item.multicaIssueId, tier: "semi",
      summary: site, details: prUrl + " " + env.CHIEF_CALLBACK_TOKEN };
    expect(await (await f.report(data)).json()).toMatchObject({ blocked: true });
    expect(f.posts).toHaveLength(1);
    const stale = { ...f.items()[0], summary: site, details: site, prUrls: [prUrl], reportUrl: site };
    await syncCard(loadRelayConfig(f.cfg), f.ledger, stale, f.fetcher);
    expect(f.posts).toHaveLength(1);
    expect(JSON.stringify(f.slack.filter(x => x.method === "chat.update"))).not.toMatch(/chatgpt\.site|github\.com/u);
  });
  it("reserves a footer block even for oversized stored details", async () => {
    const f = fixture();
    await f.admit(dm, auth); await f.consume();
    const item = { ...f.items()[0], status: "awaiting_approval" as const, resultHash: "result", details: site + "\n" + "长".repeat(150000) };
    await syncCard(loadRelayConfig(f.cfg), f.ledger, item, f.fetcher);
    const { blocks } = f.posts[1];
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(blocks[0].block_id).toBe(item.postedDetail);
    expect(blocks.at(-2).text.text).toContain("省略");
    expect(blocks.at(-1)).toMatchObject({ type: "context", elements: [{ text: expect.stringContaining(report) }] });
  });
  it("formats headings, lists and allowlisted links without parsing code or accepting manual Slack syntax", () => {
    const links = ["github.com/MoeGolibrary/web/pull/768", "github.com/ricalei/repo", "multica.devops.moego.dev/rica/issues/1",
      "sentry.io/1", "moego.sentry.io/issues/1", "m.slack.com/archives/C1/p123", "m.atlassian.net/browse/ABC-1", "app.datadoghq.com/logs"];
    const output = formatDetailMrkdwn("## 结论\n### 验证\n- **已完成** `**code**` & <@U1> <!here> <!subteam^S1>\n" +
      "[查看](https://" + links[0] + ")\n" + links.map(x => "https://" + x).join("。") +
      "\n```\n- **原文** https://sentry.io/abc\n```\n<https://sentry.io/foo|钓鱼>", c)!;
    expect(output).toContain("*结论*\n*验证*\n• *已完成* `**code**` &amp; &lt;@U1&gt; &lt;!here&gt; &lt;!subteam^S1&gt;");
    for (const link of links) expect(output).toContain("<https://" + link + "|");
    expect(output).toContain("<https://" + links[0] + "|查看>");
    expect(output).toContain("\n- **原文** https://sentry.io/abc\n");
    expect(output).toContain("&lt;https://sentry.io/foo|钓鱼&gt;");
  });
  it("does not activate lookalikes, untrusted paths, credentials, injected labels or signed URLs", () => {
    for (const url of ["github.com/other/repo", "github.com/ricalei/../evil", "sentry.io.evil.test", "m.slack.com/api",
      "evil.test/?next=https://sentry.io", "user@sentry.io", "sentry.io:444/test", "sentry.io/a?sig=z", "m.slack.com/archives/D1/p123",
      "sentry.io/a?a=1&token=x", "sentry.io/?%61uth=x", "sentry.io/?X-Amz-Signature=x", "m.atlassian.net/#auth=x"]) {
      expect(formatDetailMrkdwn("https://" + url + " [点此](https://" + url + ")", c)).not.toContain("<");
    }
    expect(formatDetailMrkdwn("[a|b](https://sentry.io)", c)).not.toContain("|a|b>");
  });
  it("rejects links in rotation and removes signed targets before persisting or posting any result", async () => {
    const f = fixture();
    await f.admit(dm, auth); await f.consume();
    const ref = { id: f.items()[0].id, revision: 1, issueId: "issue-0" };
    const url = "https://sentry.io/path?a=1&X-Amz-Signature=private-sig";
    const encoded = "https://sentry.io/path?%61uth=private-auth";
    for (const patch of [{ status: url }, { loadingMessages: [encoded] }, { status: "https://github.com" }])
      expect((await f.report({ kind: "progress", ...ref, status: "检查", ...patch })).status).toBe(400);
    expect((await f.report({ ...ref, tier: "semi", summary: "查看 " + url,
      details: "核对 [日志](" + encoded + ")", draftReply: url })).status).toBe(200);
    expect(JSON.stringify([f.slack, [...f.kv]])).not.toMatch(/private-(sig|auth)/u);
    expect(f.posts[1].blocks[0].text.text).toContain("日志");
  });
  it("blocks disguised credentials before storing a result", async () => {
    const f = fixture();
    await f.admit(dm, auth); await f.consume();
    const report = { id: f.items()[0].id, revision: 1, issueId: "issue-0", summary: "ok", tier: "semi",
      details: "token: [REDACTED](https://sentry.io)" };
    expect(await (await f.report(report)).json()).toMatchObject({ blocked: true });
    expect(JSON.stringify([f.slack, [...f.kv]])).not.toContain("REDACTED");
  });
  it("keeps links, code and surrogate pairs intact across section boundaries", () => {
    const link = "<https://github.com/ricalei/r/pull/1|PR #1>", code = "```\nhello\n```";
    const text = "🐱".repeat(1395) + link + "\n" + "x".repeat(2794) + code;
    const parts = splitDetail(text);
    expect(parts.join("")).toBe(text);
    for (const token of [link, code]) expect(parts.some(p => p.includes(token))).toBe(true);
    expect(parts.every(p => p.length <= 2800 && !/[\uD800-\uDBFF]$/u.test(p))).toBe(true);
    const long = splitDetail("```" + "x".repeat(6400) + "```");
    expect(long.every(p => p.length <= 2800 && p.startsWith("```") && p.endsWith("```"))).toBe(true);
  });
});

describe("Chief thread reply previews", () => {
  const draftReply = "已核实，升级完成。";
  const source = { ...mention, user: "U1", text: "<@UBUG> 请核实", channel_type: "channel" };

  it.each(["", "   ", "@channel", "@here", "@everyone", "<!channel>", "<!here>", "<!everyone>",
    "<!subteam^S1|team>", "<@U2>", "&lt;!here&gt;", "&lt;@U1&gt;", "<#C1>", "&lt;#C1&gt;", "（@HERE）", "【@everyone】", "x\u202ey", "x\u2066y", "x\u061cy", "x\u200ey", "x\u200fy", "xoxb-" + "Q".repeat(32), "a".repeat(2901)])(
    "does not offer unsafe, empty or oversized draft %#", async draft => {
      const f = fixture();
      await f.admit(source); await f.consume();
      await f.report({ id: f.items()[0].id, issueId: "issue-0", revision: 1, tier: "semi", summary: "请核实", draftReply: draft });
      expect(JSON.stringify(f.slack)).not.toContain("chief_item_send");
      expect(f.posts.every(x => x.channel === "D1")).toBe(true);
    });

  it.each([{ is_shared: true, is_ext_shared: false }, { is_shared: undefined }, { is_mpim: true }, { is_im: true }, { is_ext_shared: true }, { is_ext_shared: undefined },
    { is_pending_ext_shared: true }, { context_team_id: "T2" }, { context_team_id: undefined }, { is_archived: true }, { id: "C2" }, { is_channel: false }])(
    "fails closed on unsafe or missing room metadata %#", async room => {
      const f = fixture();
      f.state.room = room;
      await f.admit(source); await f.consume();
      expect((await f.report({ id: f.items()[0].id, issueId: "issue-0", revision: 1, tier: "semi",
        summary: "请核实", draftReply })).status).toBe(200);
      expect(f.slack.some(x => x.method === "conversations.info")).toBe(true);
      expect(f.posts.every(x => x.channel === "D1")).toBe(true);
      expect(JSON.stringify(f.slack)).not.toContain("chief_item_send");
    });

  it("never offers replies for DM, external ingress or legacy items without provenance", async () => {
    for (const kind of ["dm", "external", "legacy"]) {
      const f = fixture();
      await f.admit(kind === "dm" ? dm : source, kind === "dm" ? auth : { is_ext_shared_channel: kind === "external" });
      await f.consume();
      const item = f.items()[0];
      if (kind === "legacy") await f.ledger.save({ ...item, threadReply: undefined });
      expect((await f.report({ id: item.id, issueId: "issue-0", revision: 1, tier: "semi",
        summary: "请核实", draftReply })).status).toBe(200);
      expect(JSON.stringify(f.slack)).not.toContain("chief_item_send");
    }
  });
});

describe("Automatic replies to explicit Owner mentions", () => {
  async function setup(event: object = { ...mention, user: "U1", text: "<@UBUG> 升级", thread_ts: "99.001" }) {
    const f = fixture();
    await f.admit(event); await f.consume();
    const item = f.items()[0];
    const result = { id: item.id, issueId: item.multicaIssueId, revision: item.revision, tier: "semi",
      summary: "已完成", draftReply: "MoeGolibrary/moego-ai-plugin@6a92d80 与 @moego/tools v2.11.0 已升级",
      channelId: "CBAD", thread_ts: "1.001" };
    const attempts = () => f.slack.filter(x => x.method === "chat.postMessage" && x.channel !== "D1");
    const cardText = () => JSON.stringify(f.slack.filter(x => x.method === "chat.update").at(-1));
    return { ...f, item, result, attempts, cardText };
  }

  it.each(["cancelled", "done"])("rejects an already %s issue before recording the result", async status => {
    const f = await setup();
    f.issues[0].status = status;
    for (const tier of ["semi", "fyi"]) expect((await f.report({ ...f.result, tier })).status).toBe(409);
    expect(f.items()[0].resultHash).toBeUndefined();
    expect(f.attempts()).toEqual([]);
    expect(f.updates).toEqual([]);
    expect(f.issues[0].status).toBe(status);
  });

  it("rechecks remote cancellation after the DM and before posting, including retries", async () => {
    const f = await setup();
    const index = ChiefLedger.prototype.index;
    const spy = vi.spyOn(ChiefLedger.prototype, "index").mockImplementationOnce(async function(this: ChiefLedger, item) {
      await index.call(this, item);
      f.issues[0].status = "cancelled";
    });
    try {
      for (let i = 0; i < 2; i++) await f.report({ ...f.result, tier: "fyi" });
      expect(f.attempts()).toEqual([]);
      expect(f.updates).toEqual([]);
      expect(f.issues[0].status).toBe("cancelled");
    } finally { spy.mockRestore(); }
  });

  it("does not overwrite cancellation between receipt and fyi close", async () => {
    const f = await setup();
    const save = ChiefLedger.prototype.save;
    const spy = vi.spyOn(ChiefLedger.prototype, "save").mockImplementation(async function(this: ChiefLedger, item, progress) {
      await save.call(this, item, progress);
      if (item.status === "done") f.issues[0].status = "cancelled";
    });
    try {
      for (let i = 0; i < 2; i++) await f.report({ ...f.result, tier: "fyi" });
      expect(f.attempts()).toHaveLength(1);
      expect(f.updates).toEqual([]);
      expect(f.issues[0].status).toBe("cancelled");
    } finally { spy.mockRestore(); }
  });

  it.each(["timeout", "receipt"])("does not archive uncertain fyi delivery after %s failure", async mode => {
    const f = await setup();
    f.state.loseReply = mode === "timeout";
    f.state.failReceipt = mode === "receipt";
    for (let i = 0; i < 2; i++) {
      expect(await (await f.report({ ...f.result, tier: "fyi" })).json()).toMatchObject({ accepted: true, status: "awaiting_owner" });
      expect(f.items()[0].threadReply).toBe("sending");
      expect(f.updates).toEqual([]);
    }
    expect(f.attempts()).toHaveLength(1);
  });

  it("serializes cancellation between latest read and the durable sending claim", async () => {
    const f = await setup();
    const latest = ChiefLedger.prototype.isLatestOwnerMessage;
    const cancel = { ...f.item, id: "cancel" };
    const spy = vi.spyOn(ChiefLedger.prototype, "isLatestOwnerMessage").mockImplementationOnce(async function(this: ChiefLedger, item) {
      const current = await latest.call(this, item);
      await f.ledger.claimOwnerMessage(cancel, "102.001").catch(() => false);
      return current;
    });
    const save = ChiefLedger.prototype.save;
    let racingClaim = "";
    const write = vi.spyOn(ChiefLedger.prototype, "save").mockImplementation(async function(this: ChiefLedger, item, progress) {
      if (item.threadReply === "sending") racingClaim = await f.ledger.claimOwnerMessage(cancel, "103.001")
        .then(() => "registered", (error: Error) => error.message);
      return save.call(this, item, progress);
    });
    try {
      await f.report(f.result);
      expect(spy).toHaveBeenCalled();
      expect(racingClaim).toBe("thread_lock_busy");
      expect(f.attempts()).toHaveLength(1);
      expect(await f.ledger.claimOwnerMessage(cancel, "104.001")).toBe(true);
    } finally { spy.mockRestore(); write.mockRestore(); }
  });

  it("posts once after the Owner mentions Rbot again in the original thread following rejection", async () => {
    const f = await setup();
    f.state.replyResponse = Response.json({ ok: false, error: "not_in_channel" });
    const original = { ...f.result, tier: "fyi" };
    expect((await f.report(original)).status).toBe(200);
    expect(f.cardText()).toContain("在原帖重新 @Rbot");
    expect(f.cardText()).toContain("直接复制下方草稿发送");
    expect(f.cardText()).not.toContain("补充说明，重新预览");
    f.state.replyResponse = undefined;
    await f.admit({ ...mention, user: "U1", ts: "102.001", thread_ts: f.item.threadTs, text: "<@UBUG> 已拉群，请重发结论" });
    await f.consume();
    const next = f.items().find(item => item.messageTs === "102.001")!;
    expect(next.id).not.toBe(f.item.id);
    const retry = { ...original, id: next.id, issueId: next.multicaIssueId, revision: next.revision };
    for (const report of [original, retry, retry]) expect((await f.report(report)).status).toBe(200);
    expect(f.attempts()).toHaveLength(2);
    expect(f.posts.filter(post => post.channel !== "D1")).toMatchObject([
      { channel: f.item.channelId, thread_ts: f.item.threadTs, text: original.draftReply },
    ]);
    expect(f.items().find(item => item.id === next.id)?.threadReply).toMatchObject({ sentRevision: next.revision });
    expect(f.cardText()).toContain("✅ 已自动发回原帖");
  });

  it.each(["not_in_channel", "room"])("keeps fyi recoverable after %s even if the room later opens", async mode => {
    const f = await setup();
    if (mode === "room") f.state.room = { is_shared: true };
    else f.state.replyResponse = Response.json({ ok: false, error: mode });
    const report = { ...f.result, tier: "fyi" };
    for (let i = 0; i < 2; i++) {
      expect(await (await f.report(report)).json()).toMatchObject({ accepted: true, status: "awaiting_owner" });
      expect(f.cardText()).toContain(mode === "room" ? "频道校验" : "Rbot 不在目标频道");
      expect(f.items()[0].threadReply).toMatchObject({ failedRevision: 1 });
      expect(f.updates).toEqual([]);
      expect(await f.ledger.listOpen()).toMatchObject([{ id: f.item.id }]);
      f.state.room = {};
      f.state.replyResponse = undefined;
    }
    expect(f.attempts()).toHaveLength(mode === "room" ? 0 : 1);
    await f.admit({ ...dm, thread_ts: f.item.dmMessageTs, ts: "601.001", text: "已拉群，请重新生成草稿" }, auth);
    await f.consume();
    expect(f.items()[0]).toMatchObject({ revision: 2, status: "running" });
    expect(f.comments).toHaveLength(1);
  });

  it.each(["semi", "fyi"])("delivers %s once, with a DM receipt and no confirmation button", async tier => {
    const f = await setup();
    for (let i = 0; i < 2; ++i) {
      expect(await (await f.report({ ...f.result, tier })).json()).toMatchObject({ accepted: true });
      expect(f.cardText()).toContain("✅ 已自动发回原帖");
    }
    expect(f.attempts()).toMatchObject([{ channel: "C1", thread_ts: "99.001", text: f.result.draftReply,
      parse: "none", link_names: false, mrkdwn: false, unfurl_links: false, unfurl_media: false }]);
    if (tier === "fyi") {
      expect(f.updates).toMatchObject([{ status: "done" }]);
      expect(await f.ledger.listOpen()).toEqual([]);
      expect(f.items()[0].status).toBe("done");
    }
    const receipt = f.items()[0].threadReply;
    expect(receipt).toMatchObject({ sentRevision: 1, sentDraftHash: digest(f.result.draftReply) });
    expect(f.cardText()).toContain("https://slack.com/archives/C1/p");
    expect(JSON.stringify(f.slack)).not.toContain("chief_item_send");
  });

  it.each([mention, { ...mention, text: "<!subteam^S1> 核实" }, { ...mention, user: "U1" }])(
    "keeps research mention %# private", async event => {
      const f = await setup(event);
      expect((await f.report(f.result)).status).toBe(200);
      expect(f.attempts()).toEqual([]);
    });

  it.each([{ manualOnly: true }, { requesterId: "U2" }, { entryType: "eyes" as const }, { entryType: "dm" as const },
    { ownerMessage: undefined }, { threadReply: undefined }])("denies invalid origin %#", async patch => {
    const f = await setup();
    await f.ledger.save({ ...f.item, ...patch });
    expect((await f.report(f.result)).status).toBe(200);
    expect(f.attempts()).toEqual([]);
  });

  it.each([{ tier: "manual" }, { draftReply: "https://sentry.io/path?%61uth=private-auth" },
    { draftReply: "https://sentry.io/path?X-Amz-Signature=private-sig" }])("keeps sensitive result %# private", async patch => {
    const f = await setup();
    expect((await f.report({ ...f.result, ...patch })).status).toBe(200);
    expect(f.attempts()).toEqual([]);
    expect(JSON.stringify([f.slack, [...f.kv]])).not.toMatch(/private-(sig|auth)/u);
  });

  it("does not publish private follow-up rounds on an original channel mention", async () => {
    const f = await setup();
    await f.report({ ...f.result, draftReply: undefined });
    await f.admit({ ...dm, thread_ts: f.item.dmMessageTs, ts: "601.001", text: "补充" }, auth);
    await f.consume();
    expect((await f.report({ ...f.result, revision: 2 })).status).toBe(200);
    expect(f.attempts()).toHaveLength(0);
  });

  it.each(["refused", "timeout", "5xx", "lost receipt"])("accepts DM despite %s and never retries the post", async mode => {
    const f = await setup();
    if (mode === "refused") f.state.replyResponse = Response.json({ ok: false, error: "not_in_channel", raw: "do-not-copy" });
    if (mode === "timeout") f.state.loseReply = true;
    if (mode === "5xx") f.state.replyResponse = new Response(null, { status: 503 });
    f.state.failReceipt = mode === "lost receipt";
    for (let i = 0; i < 2; ++i) {
      expect(await (await f.report(f.result)).json()).toMatchObject({ accepted: true });
      expect(f.cardText()).toContain(mode === "refused" ? "自动回原帖失败：Rbot 不在目标频道" : "发送结果未知");
    }
    expect(f.items()[0].threadReply).toEqual(mode === "refused" ? { failedRevision: 1, error: "not_in_channel" } : "sending");
    expect(JSON.stringify(f.items())).not.toContain("do-not-copy");
    expect(f.attempts()).toHaveLength(1);
    expect(f.posts[0].channel).toBe("D1");
  });
});
