import { createHmac } from "node:crypto";
import { acceptSlack, consumeQueue } from "../src/http.js";
import { chiefCallback } from "../src/chief-callback.js";
import { routeInteractivity } from "../src/chief-interactivity.js";
import { acceptSlackInteractivity, loadReviewForwardRuntime } from "../src/review-forward.js";
import { ChiefLedger, type LedgerItem } from "../src/chief-ledger.js";
import { loadRelayConfig } from "../src/config.js";

export const env = {
  SLACK_SIGNING_SECRET: "sign", SLACK_TEAM_ID: "T1", RELAY_OWNER_SLACK_USER_ID: "U1",
  SLACK_TARGET_USER_IDS: "U1", SLACK_TARGET_SUBTEAM_IDS: "S1", SLACK_ALLOWED_CHANNEL_IDS: "all",
  SLACK_USER_TOKEN: "user", SLACK_BOT_TOKEN: "bot", SLACK_BUG_BOT_USER_ID: "UBUG",
  SLACK_BUG_ALLOWED_SENDER_IDS: "U1,U2", MULTICA_API_BASE_URL: "https://multica.test", MULTICA_API_TOKEN: "test",
  MULTICA_WORKSPACE_ID: "review-ws", MULTICA_PROJECT_ID: "review-project", MULTICA_AGENT_ID: "review-agent",
  MULTICA_BUG_WORKSPACE_ID: "bug-ws", MULTICA_BUG_PROJECT_ID: "bug-project", MULTICA_BUG_AGENT_ID: "bug-agent",
  KV_REST_API_URL: "https://kv.test", KV_REST_API_TOKEN: "test", QSTASH_TOKEN: "test",
  QSTASH_CURRENT_SIGNING_KEY: "test", QSTASH_NEXT_SIGNING_KEY: "test",
  RELAY_CONSUMER_URL: "https://relay.test/api/queue/consume",
  CHIEF_LEDGER_ENABLED: "true", MULTICA_CHIEF_WORKSPACE_ID: "personal",
  MULTICA_CHIEF_PROJECT_ID: "private", MULTICA_CHIEF_AGENT_ID: "chief",
  CHIEF_CALLBACK_TOKEN: "a".repeat(40), CHIEF_REVIEW_CALLBACK_TOKEN: "b".repeat(40),
};
export const mention = { type: "message", channel: "C1", user: "U2", ts: "100.001", text: "<@U1> 帮我看看" };
export const dm = { ...mention, channel: "D1", channel_type: "im", user: "U1", text: "查看未结事项" };
export const eyes = { type: "reaction_added", reaction: "eyes", user: "U1",
  item: { type: "message", channel: "D2", ts: "100.001" } };
export const auth = { authorizations: [{ user_id: "UBUG", is_bot: true, team_id: "T1" }] };
export const pr = { ...mention, text: "<!subteam^S1> review https://github.com/org/repo/pull/19" };

function signed(body: string, secret: string) {
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request("https://relay.test", { method: "POST", body, headers: {
    "x-slack-request-timestamp": ts,
    "x-slack-signature": "v0=" + createHmac("sha256", secret).update("v0:" + ts + ":" + body).digest("hex"),
  } });
}
export function fixture(overrides: NodeJS.ProcessEnv = {}) {
  const cfg = { ...env, ...overrides };
  const queue: any[] = [], slack: any[] = [], issues: any[] = [], posts: any[] = [], comments: any[] = [];
  const updates: any[] = [];
  const dedup: (string | null)[] = [];
  const kv = new Map<string, string>();
  const state = { bot: "UBUG", dmUser: "U1", member: true, loseIssue: false, issueError: 0,
    runStatus: "queued", firstStatus: "", hideRuns: false, loseComment: false, commentError: 0, updateError: 0, loseCard: false, reactionFailure: "",
    replyResponse: undefined as Response | undefined, failReceipt: false, loseReply: false,
    reactionsGetError: "", room: {} as Record<string, unknown>, failCardUpdate: false,
    original: { ...mention, text: "私聊消息", thread_ts: "90.001" } as Record<string, unknown> };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const headers = new Headers(init?.headers);
    if (url.host === "qstash.upstash.io") {
      dedup.push(headers.get("Upstash-Deduplication-Id"));
      queue.push(body);
      return Response.json({ messageId: "queued" });
    }
    if (url.host === "kv.test") {
      const [op, key, value] = body;
      if (op === "GET") return Response.json({ result: kv.get(key) ?? null });
      if (op === "SET") {
        if (body.includes("NX") && kv.has(key)) return Response.json({ result: null });
        if (state.failReceipt && value.includes('"sentRevision"')) throw new Error("receipt unavailable");
        kv.set(key, value); return Response.json({ result: "OK" });
      }
      if (op === "EVAL") {
        if (kv.get(body[3]) === body[4]) kv.delete(body[3]);
        return Response.json({ result: 1 });
      }
    }
    if (url.host === "slack.com") {
      const method = url.pathname.split("/").pop();
      slack.push({ method, ...body });
      if (headers.get("authorization") !== "Bearer " + (method === "reactions.get" ? "user" : "bot"))
        throw new Error("wrong Slack identity");
      if (method === "auth.test") return Response.json({ ok: true, team_id: "T1", user_id: state.bot, bot_id: "BBOT" });
      if (method === "users.info") return Response.json({ ok: true, user: { id: url.searchParams.get("user"),
        team_id: state.member ? "T1" : "T2", is_bot: false } });
      if (method === "conversations.info") return Response.json({ ok: true, channel: {
        id: url.searchParams.get("channel"), is_channel: true, is_im: false, is_mpim: false,
        is_shared: false, is_ext_shared: false, context_team_id: "T1", ...state.room,
      } });
      if (method === "chat.update" && state.failCardUpdate) throw new Error("update timeout");
      if (method === "conversations.open") return Response.json({ ok: true, channel: { id: "D1", user: state.dmUser } });
      if (method === "conversations.history" || method === "conversations.replies")
        return Response.json({ ok: true, messages: posts });
      if (method === "chat.postMessage") {
        if (state.replyResponse && body.channel !== "D1") return state.replyResponse.clone();
        const post = { ...body, ts: String(500 + posts.length) + ".001", user: "UBUG" };
        posts.push(post);
        if (state.loseReply && body.channel !== "D1") throw new Error("timeout");
        if (state.loseCard) { state.loseCard = false; throw new Error("timeout"); }
        return Response.json({ ok: true, ts: post.ts, channel: post.channel });
      }
      if (method === "reactions.get") {
        if (state.reactionsGetError) return Response.json({ ok: false, error: state.reactionsGetError });
        return Response.json({ ok: true, channel: url.searchParams.get("channel"), message: state.original });
      }
      if (method === "reactions.add" && state.reactionFailure) {
        if (state.reactionFailure === "transport") throw new Error(env.CHIEF_CALLBACK_TOKEN);
        return Response.json({ ok: false, error: state.reactionFailure });
      }
      if (["chat.update", "views.open", "reactions.add", "assistant.threads.setStatus"].includes(method!)) return Response.json({ ok: true });
    }
    if (url.host === "hooks.slack.com") {
      slack.push({ method: "ephemeral", ...body });
      return new Response("ok");
    }
    if (url.host === "multica.test" || url.host === "multica.devops.moego.dev") {
      if (url.pathname.startsWith("/api/agents/")) return Response.json({ id: "review-agent", workspace_id: "review-ws" });
      if (url.pathname === "/api/issues/search") return Response.json({ issues });
      if (url.pathname === "/api/issues") {
        if (state.issueError) return new Response(null, { status: state.issueError });
        const issue = { ...body, id: "issue-" + issues.length, workspace_id: headers.get("x-workspace-id") };
        issues.push(issue);
        if (state.loseIssue) { state.loseIssue = false; throw new Error("lost"); }
        return Response.json(issue);
      }
      if (url.pathname.endsWith("/task-runs")) {
        const issue = issues.find(x => x.id === url.pathname.split("/").at(-2));
        const run = { issue_id: issue.id, workspace_id: issue.workspace_id, agent_id: issue.assignee_id, status: state.runStatus,
          started_at: new Date(Date.now() - 65000).toISOString(), delivered_comment_ids: [] };
        const runs = comments.filter(x => x.issue_id === issue.id && x.author_type === "member")
          .map(x => ({ ...run, id: "run-" + x.id, trigger_comment_id: x.id }));
        return Response.json([{ ...run, status: state.firstStatus || run.status, id: "first" }, ...state.hideRuns ? [] : runs]);
      }
      if (url.pathname.endsWith("/comments")) {
        const issue_id = url.pathname.split("/").at(-2);
        if (init?.method === "POST") {
          if (state.commentError) return new Response(null, { status: state.commentError });
          comments.push({ ...body, id: "comment-" + comments.length, issue_id, author_type: "member" });
          if (state.loseComment) { state.loseComment = false; throw new Error("lost"); }
          return Response.json(comments.at(-1));
        }
        return Response.json(comments.filter(x => x.issue_id === issue_id));
      }
      const issue = issues.find(x => url.pathname.endsWith("/" + x.id));
      if (issue && init?.method === "PUT") {
        updates.push({ id: issue.id, workspace: headers.get("x-workspace-id"), ...body });
        if (state.updateError) return new Response(env.CHIEF_CALLBACK_TOKEN, { status: state.updateError });
        issue.status = body.status;
      }
      if (issue) return Response.json(issue);
    }
    throw new Error("unexpected: " + url.pathname);
  };
  const ledger = ChiefLedger.connect(loadRelayConfig({ ...cfg, CHIEF_LEDGER_ENABLED: "true" }), fetcher);
  const items = () => [...kv.entries()].filter(([key]) => key.startsWith(ledger.prefix) &&
    /^[a-f0-9]{64}$/.test(key.slice(ledger.prefix.length))).map(([,v]) => JSON.parse(v) as LedgerItem);
  const admit = (event: unknown, extra = {}, secret = "sign") => acceptSlack(signed(JSON.stringify({
    type: "event_callback", team_id: "T1", event, ...extra }), secret), cfg, fetcher);
  const consume = (job = queue.at(-1), override = {}) => consumeQueue(new Request(env.RELAY_CONSUMER_URL,
    { method: "POST", body: JSON.stringify(job) }), { ...cfg, ...override }, fetcher);
  const report = (data?: object, token = env.CHIEF_CALLBACK_TOKEN) => chiefCallback(new Request("https://relay.test", {
    method: data ? "POST" : "GET", headers: { authorization: "Bearer " + token }, body: JSON.stringify(data) }), cfg, fetcher);
  const click = (payload: object, secret = "sign") => routeInteractivity(signed(
    new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), secret),
    req => acceptSlackInteractivity(req, { ...loadReviewForwardRuntime(cfg), fetchImpl: fetcher }), cfg, fetcher);
  const current = (id: string, revision: number, issueId: string, token = env.CHIEF_CALLBACK_TOKEN, override = {}) =>
    chiefCallback(new Request("https://relay.test/api/multica/chief?" + new URLSearchParams({ id, revision: String(revision), issueId }),
      { headers: { authorization: "Bearer " + token } }), { ...cfg, ...override }, fetcher);
  return { cfg, queue, dedup, kv, slack, posts, issues, comments, updates, state, items, ledger, admit, consume, report, current, click, fetcher };
}
