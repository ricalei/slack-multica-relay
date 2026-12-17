import { describe, expect, it, vi } from "vitest";
import { auth, dm, fixture, mention } from "./chief-fixture.js";
vi.mock("@upstash/qstash", () => ({ Receiver: class { verify = async () => true; } }));

async function setup() {
  const f = fixture({ SLACK_INTERN_SIGNING_SECRET: "intern", SLACK_INTERN_BOT_TOKEN: "intern-token" });
  await f.admit(mention); await f.consume();
  const item = f.items()[0];
  const button = (action: string) => ({ type: "block_actions", trigger_id: "trigger", team: { id: "T1" },
    user: { id: "U1" }, channel: { id: item.dmChannelId }, message: { ts: item.dmMessageTs },
    actions: [{ action_id: "chief_item_" + action, value: item.id + ":1" }] });
  return { ...f, item, button };
}

describe("Chief interactivity", () => {
  it("preserves the RIntern handler and signing identity for its own prefix only", async () => {
    const f = await setup();
    const payload = { ...f.button("done"), actions: [{ action_id: "fintech_forward_pr_review:1", value: "{}" }] };
    expect((await f.click(payload, "intern")).status).toBe(200);
    expect((await f.click(payload, "sign")).status).toBe(401);
    expect((await f.click(f.button("done"), "intern")).status).toBe(401);
    expect(f.queue).toHaveLength(1);
  });
  it("silently ignores non-owner, wrong team, disallowed target and forged modal", async () => {
    const f = await setup();
    for (const override of [{ user: { id: "U2" } }, { team: { id: "T2" } }, { channel: { id: "C1" } }])
      expect((await f.click({ ...f.button("revise"), ...override })).status).toBe(200);
    await f.click({ type: "view_submission", user: { id: "U2" }, team: { id: "T1" },
      view: { callback_id: "chief_item_revise", private_metadata: "invalid" } });
    expect(f.queue).toHaveLength(1);
    expect(f.slack.some(x => x.method === "views.open")).toBe(false);
    await f.click({ ...f.button("done"), message: { ts: "4.0" } });
    await f.consume();
    expect(f.items()[0].status).toBe("running");
  });
  it.each([["done", "done"], ["dismiss", "dismissed"]])("makes %s terminal against old results and clicks", async (action, status) => {
    const f = await setup();
    await f.click(f.button(action)); await f.consume();
    await f.click(f.button("handoff")); await f.consume();
    await f.consume(f.queue[0]);
    expect((await f.report({ id: f.item.id, issueId: "issue-0", revision: 1, summary: "old", tier: "semi" })).status).toBe(409);
    expect(f.items()[0].status).toBe(status);
    expect(f.updates).toEqual([{ id: "issue-0", workspace: "personal", status: "done", suppress_run: true }]);
    expect(f.posts).toHaveLength(1);
    expect(f.issues).toHaveLength(1);
    expect(await f.ledger.listOpen()).toEqual([]);
    expect(JSON.stringify(f.slack.at(-1))).not.toContain("chief_item_");
  });
  it("submits a scoped modal and wakes the Chief once per revision", async () => {
    const f = await setup();
    await f.click(f.button("revise"));
    const view = f.slack.at(-1).view;
    expect(view.callback_id).toBe("chief_item_revise");
    const submit = (value: string) => f.click({ type: "view_submission", user: { id: "U1" }, team: { id: "T1" },
      view: { ...view, state: { values: { instruction: { note: { value } } } } } });
    expect(await (await submit("Bearer " + "Q".repeat(28))).json()).toMatchObject({ response_action: "errors" });
    expect(f.queue).toHaveLength(1);
    expect((await submit("改短一些")).status).toBe(200);
    await f.consume(); await f.consume();
    expect(f.items()[0]).toMatchObject({ revision: 2, notes: ["改短一些"], status: "running", multicaIssueId: "issue-0" });
    expect(f.issues).toHaveLength(1);
    expect(f.comments).toHaveLength(1);
    expect(JSON.parse(f.comments[0].content.split("\n")[1])).toMatchObject({ note: "改短一些", revision: 2 });
    expect(f.posts).toHaveLength(1);
  });
  it("keeps manual restrictions across handoff and refreshes the card", async () => {
    const f = fixture();
    await f.admit(mention, { is_ext_shared_channel: true }); await f.consume();
    const item = f.items()[0];
    await f.click({ type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "D1" },
      message: { ts: item.dmMessageTs }, actions: [{ action_id: "chief_item_handoff", value: item.id + ":1" }] });
    await f.consume(); await f.consume();
    expect(f.issues).toHaveLength(1);
    await f.report({ id: item.id, revision: 2, issueId: "issue-0", tier: "fyi", summary: "done" });
    expect(f.items()[0]).toMatchObject({ tier: "manual", status: "awaiting_owner" });
    expect(f.posts).toHaveLength(1);
  });
  it("never treats the owner's own root as a lost bot post", async () => {
    const f = fixture();
    f.state.loseCard = true;
    await f.admit(dm, auth); await f.consume();
    await f.admit({ ...dm, thread_ts: dm.ts, ts: "501.001", text: "补充" }, auth);
    await f.consume();
    expect(f.items()[0].dmMessageTs).toBe(f.posts[0].ts);
    expect(f.slack.some(s => s.method === "chat.update" && s.ts === dm.ts)).toBe(false);
  });
  it("recovers a lost root before an owner reply and deduplicates the reply across retries", async () => {
    const f = fixture();
    f.state.loseCard = true;
    await f.admit(mention);
    expect((await f.consume()).status).toBe(503);
    await f.admit({ ...dm, thread_ts: f.posts[0].ts, ts: "501.001", text: "补充" }, auth);
    await f.consume();
    await f.consume(f.queue[0]); await f.consume();
    expect(f.items()).toMatchObject([{ revision: 2, notes: ["补充"] }]);
    expect(f.posts).toHaveLength(1);
    expect(f.issues).toHaveLength(1);
    expect(f.comments).toHaveLength(1);
  });
  it("threads an owner follow-up into the same ledger item", async () => {
    const f = await setup();
    await f.admit({ ...dm, ts: "101.001", thread_ts: f.item.dmMessageTs, text: "补充" }, auth);
    await f.consume(); await f.consume();
    expect(f.items()).toMatchObject([{ notes: ["补充"], revision: 2 }]);
    expect(f.posts).toHaveLength(1);
    expect(f.issues).toHaveLength(1);
    expect(f.comments).toHaveLength(1);
  });
});

describe("Chief issue lifecycle", () => {
  it.each(["done", "dismiss", "fyi"])("keeps the card usable if closing on %s fails", async action => {
    const f = await setup();
    const logger = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      f.state.updateError = 503;
      if (action === "fyi") {
        expect((await f.report({ id: f.item.id, revision: 1, issueId: "issue-0", tier: "fyi", summary: "ok" })).status).toBe(200);
      } else {
        await f.click(f.button(action));
        expect((await f.consume()).status).toBe(200);
      }
      expect(f.updates).toEqual([{ id: "issue-0", workspace: "personal", status: "done", suppress_run: true }]);
      expect(logger.mock.calls).toEqual([["chief_close_failed"]]);
      expect(f.slack.at(-1)).toMatchObject({ method: "chat.update", ts: f.item.dmMessageTs });
      expect(await f.ledger.listOpen()).toEqual([]);
    } finally { logger.mockRestore(); }
  });

  it.each(["semi", "manual", "fyi"])("closes only a terminal Chief result for %s", async tier => {
    const f = await setup();
    const data = { id: f.item.id, revision: 1, issueId: "issue-0", tier, summary: "ok" };
    for (let i = 0; i < 2; i++) expect((await f.report(data)).status).toBe(200);
    expect(f.updates).toEqual(tier === "fyi" ? [{ id: "issue-0", workspace: "personal", status: "done", suppress_run: true }] : []);
    await f.admit({ ...dm, thread_ts: f.item.dmMessageTs, ts: "502.001" }, auth); await f.consume();
    expect(f.comments).toHaveLength(tier === "fyi" ? 0 : 1);
  });

  it("never closes a reassigned issue", async () => {
    const f = await setup();
    f.issues[0].assignee_id = "other";
    await f.click(f.button("done")); await f.consume();
    expect(f.updates).toEqual([]);
    expect(f.items()[0].status).toBe("done");
  });
});

describe("Chief status button", () => {
  const response_url = "https://hooks.slack.com/actions/T1/B1/fixture";
  it.each(["running", "completed", "failed"])("reports %s privately without creating another task", async status => {
    const f = await setup();
    f.state.runStatus = status;
    await f.report({ kind: "progress", id: f.item.id, revision: 1, issueId: "issue-0", status: "正在核对" });
    const before = f.items();
    f.slack.length = 0;
    expect((await f.click({ ...f.button("status"), response_url })).status).toBe(200);
    const feedback = f.slack.find(s => s.method === "ephemeral");
    expect(feedback).toMatchObject({ response_type: "ephemeral", replace_original: false });
    expect(feedback.text).toContain("`" + status + "`");
    const animation = f.slack.filter(s => s.method === "assistant.threads.setStatus");
    if (status === "running") {
      expect(feedback.text).toContain("已耗时 1 分 5 秒");
      expect(feedback.text).toContain("正在核对");
      expect(animation).toMatchObject([{ thread_ts: f.item.dmMessageTs, status: "正在核对" }]);
    } else {
      expect(feedback.text).toContain("尚未收到回执");
      expect(animation).toHaveLength(0);
    }
    expect(f.items()).toEqual(before);
    expect(f.queue).toHaveLength(1);
  });

  it("reports unknown when no Chief run is visible", async () => {
    const f = await setup();
    f.issues[0].assignee_id = "other";
    f.slack.length = 0;
    await f.click({ ...f.button("status"), response_url });
    expect(f.slack.find(s => s.method === "ephemeral").text).toContain("暂时无法确认");
    expect(f.slack.some(s => s.method === "assistant.threads.setStatus")).toBe(false);
  });
  it("does not report an older live run for a newer completed comment", async () => {
    const f = await setup();
    await f.admit({ ...dm, ts: "502.001", thread_ts: f.item.dmMessageTs, text: "继续" }, auth); await f.consume();
    f.state.firstStatus = "running";
    f.state.runStatus = "failed";
    f.slack.length = 0;
    const button = f.button("status");
    button.actions[0].value = f.item.id + ":2";
    await f.click({ ...button, response_url });
    expect(f.slack.find(s => s.method === "ephemeral").text).toContain("最新状态 \`failed\`");
    expect(f.slack.some(s => s.method === "assistant.threads.setStatus")).toBe(false);
  });
  it("does not re-light the animation during a concurrent terminal callback", async () => {
    const f = await setup();
    f.slack.length = 0;
    await f.ledger.locked(f.item.id, () => f.click({ ...f.button("status"), response_url }));
    expect(f.slack.some(s => s.method === "assistant.threads.setStatus")).toBe(false);
  });
  it("clears a blocked follow-up and rejects the previous round's heartbeat", async () => {
    const f = await setup();
    await f.admit({ ...dm, ts: "502.001", thread_ts: f.item.dmMessageTs, text: "token: REDACTED" }, auth);
    await f.consume();
    expect(f.items()[0].blocked).toBe(true);
    expect(f.slack.filter(s => s.method === "assistant.threads.setStatus").at(-1).status).toBe("");
    expect((await f.report({ id: f.item.id, issueId: "issue-0", revision: 1, kind: "progress", status: "核实" })).status).toBe(409);
  });

  it("ignores bad signatures, wrong identities, fake callbacks, stale cards and closed tasks", async () => {
    const f = await setup(), button = { ...f.button("status"), response_url };
    const count = f.slack.length;
    expect((await f.click(button, "intern")).status).toBe(401);
    for (const change of [{ user: { id: "U2" } }, { team: { id: "T2" } }, { message: { ts: "99.01" } },
      { channel: { id: "D2" } }, { actions: [{ ...button.actions[0], value: f.item.id + ":2" }] },
      { response_url: "https://hooks.slack.com.evil.test/actions/T1/B1/x" },
      { response_url: "https://hooks.slack.com/services/T1/B1/x" }, { response_url: undefined }])
      await f.click({ ...button, ...change });
    expect(f.slack.length).toBe(count);
    await f.click(f.button("dismiss")); await f.consume();
    const after = f.slack.length;
    await f.click(button);
    expect(f.slack.length).toBe(after);
    expect(f.slack.filter(s => s.method === "assistant.threads.setStatus").at(-1).status).toBe("");
  });
});
