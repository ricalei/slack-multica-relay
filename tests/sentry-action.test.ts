import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { routeInteractivity } from "../src/chief-interactivity.js";
import { acceptSlackInteractivity, type ReviewForwardRuntime } from "../src/review-forward.js";
import {
  extractIssueOrg,
  loadSentryActionRuntime,
  matchesSentryTargetState,
  replaceSentrySelectWithDone,
  routeSentryActionInteractivity,
  SENTRY_ACTION_DONE_PREFIX,
  SENTRY_ACTION_PREFIX,
  type SentryActionOp,
  type SentryActionRuntime,
} from "../src/sentry-action.js";
import { MemoryThreadStore } from "../src/thread-store.js";

function signBody(body: string, secret: string, ts = Math.floor(Date.now() / 1000)): Headers {
  const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  return new Headers({
    "content-type": "application/x-www-form-urlencoded",
    "x-slack-request-timestamp": String(ts),
    "x-slack-signature": sig,
  });
}

function makeSelectRequest(payload: unknown, secret: string): Request {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  return new Request("https://relay.invalid/api/slack/interactivity", {
    method: "POST",
    headers: signBody(body, secret),
    body,
  });
}

function sampleSelectPayload(
  op: SentryActionOp = "a10",
  overrides: Partial<{
    actionId: string;
    selectedValue: string;
    userId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
  }> = {},
) {
  const sentryId = "7603235679";
  const mid = "01a27c73-a136-7080-93e9-e76e3701539c";
  const actionId = overrides.actionId ?? `${SENTRY_ACTION_PREFIX}:${sentryId}`;
  const selectedValue = overrides.selectedValue ?? `${op}|${sentryId}|${mid}|FIN-323`;
  return {
    type: "block_actions",
    team: { id: overrides.teamId ?? "T011CF3CMJN" },
    user: { id: overrides.userId ?? "U051BV5QYDB" },
    channel: { id: overrides.channelId ?? "C0CLX3BH0Q7" },
    response_url: "https://hooks.slack.com/actions/T1/B1/abc",
    message: {
      ts: overrides.messageTs ?? "1797474884.615549",
      thread_ts: "1797470329.938399",
      text: "FinTech Sentry 闭环日报",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "• *ONLINE-BOOKING-CLIENT-WEB-223*" } },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: "fintech_forward_pr_review:moego-online-booking-client-web:1400",
              text: { type: "plain_text", text: "📤 转发 PR #1400" },
              value: "{}",
            },
            {
              type: "static_select",
              action_id: actionId,
              placeholder: { type: "plain_text", text: "Sentry 处置" },
              options: [{ text: { type: "plain_text", text: "🔕 10 次后再现" }, value: selectedValue }],
            },
          ],
        },
      ],
    },
    actions: [
      {
        type: "static_select",
        action_id: actionId,
        selected_option: { value: selectedValue },
      },
    ],
  };
}

function makeRuntime(
  fetchImpl: typeof fetch,
  overrides: Partial<SentryActionRuntime> = {},
): SentryActionRuntime {
  return {
    signingSecrets: ["intern-secret"],
    botToken: "xoxb-intern",
    sentryBaseUrl: "https://sentry.io",
    sentryToken: "sntrys-test",
    sentryOrg: "moego-ey",
    allowedProjects: new Set(["boarding-desktop", "business-mobile", "client-web", "online-booking-client-web"]),
    teamId: "T011CF3CMJN",
    allowedSenderIds: new Set(["U05GLCUAUTU", "U051BV5QYDB"]),
    blockedSenderIds: new Set(),
    multica: {
      apiBaseUrl: "https://multica.devops.moego.dev",
      apiToken: "multica-test-token",
      workspaceId: "3c28e34d-5112-4b7b-bba0-2a4ec4d61b04",
      projectId: "76b3be44-d4c9-49bc-8ea6-93cee13fd4fd",
    },
    store: new MemoryThreadStore(),
    fetchImpl,
    ...overrides,
  };
}

describe("sentry-action interactivity", () => {
  it("delegates unrelated actions across the 3-way chief -> sentry -> review-forward chain", async () => {
    const prVal = JSON.stringify({
      pr_url: "https://github.com/MoeGolibrary/moego-mobile/pull/3121",
      pr_num: "3121",
      short_id: "BUSINESS-MOBILE-7D7",
      ident: "FIN-286",
    });
    const payload = {
      type: "block_actions",
      team: { id: "T011CF3CMJN" },
      user: { id: "U05GLCUAUTU" },
      channel: { id: "C0CLX3BH0Q7" },
      response_url: "https://hooks.slack.com/actions/T1/B1/abc",
      message: { ts: "1797474884.1", blocks: [] },
      actions: [{ action_id: "fintech_forward_pr_review:moego-mobile:3121", value: prVal }],
    };
    const posted: string[] = [];
    const rfRuntime: ReviewForwardRuntime = {
      signingSecrets: ["intern-secret"],
      botToken: "xoxb-intern",
      teamId: "T011CF3CMJN",
      allowedSenderIds: new Set(["U05GLCUAUTU"]),
      targetChannelId: "C09QB3843DG",
      subteamId: "S072KGYD1AB",
      subteamHandle: "fintech-front-end",
      workspaceUrl: "https://moegoworkspace.slack.com",
      store: new MemoryThreadStore(),
      fetchImpl: async (url) => {
        posted.push(String(url));
        return Response.json({ ok: true, ts: "1797499999.1" });
      },
    };
    const req = makeSelectRequest(payload, "intern-secret");
    const res = await routeInteractivity(
      req,
      (nextReq) =>
        routeSentryActionInteractivity(
          nextReq,
          (rfReq) => acceptSlackInteractivity(rfReq, rfRuntime),
          makeRuntime(async () => new Response("{}")),
        ),
      {},
    );
    expect(res.status).toBe(200);
    expect(posted.some((u) => u.endsWith("chat.postMessage"))).toBe(true);
  });

  it("rejects missing teamId config with 503, invalid signature with 401, and team mismatch with 403", async () => {
    const resNoTeam = await routeSentryActionInteractivity(
      makeSelectRequest(sampleSelectPayload("r"), "intern-secret"),
      async () => new Response("fallback"),
      makeRuntime(async () => new Response("{}"), { teamId: undefined }),
    );
    expect(resNoTeam.status).toBe(503);

    const resBadSig = await routeSentryActionInteractivity(
      makeSelectRequest(sampleSelectPayload("r"), "wrong-secret"),
      async () => new Response("fallback"),
      makeRuntime(async () => new Response("{}")),
    );
    expect(resBadSig.status).toBe(401);

    const resBadTeam = await routeSentryActionInteractivity(
      makeSelectRequest(sampleSelectPayload("r", { teamId: "T_OTHER" }), "intern-secret"),
      async () => new Response("fallback"),
      makeRuntime(async () => new Response("{}")),
    );
    expect(resBadTeam.status).toBe(403);
  });

  it("extracts org from real Sentry permalink and blocks cross-org, cross-project, and merged ID mismatches fail-closed", async () => {
    expect(extractIssueOrg({ permalink: "https://moego-ey.sentry.io/issues/7603235679/" })).toBe("moego-ey");
    expect(extractIssueOrg({ permalink: "https://sentry.io/organizations/moego-ey/issues/7603235679/" })).toBe("moego-ey");
    expect(extractIssueOrg({ permalink: "https://us.sentry.io/issues/7603235679/" })).toBeUndefined();

    const cases = [
      { id: "7603235679", permalink: "https://other-org.sentry.io/issues/7603235679/", project: { slug: "client-web" } },
      { id: "7603235679", permalink: "https://moego-ey.sentry.io/issues/7603235679/", project: { slug: "other-proj" } },
      { id: "9999999999", permalink: "https://moego-ey.sentry.io/issues/9999999999/", project: { slug: "client-web" } },
    ];
    for (const issueBody of cases) {
      const calls: Array<{ url: string; method: string }> = [];
      const fetchMock: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({ url, method });
        if (url.includes("sentry.io")) return Response.json({ shortId: "X-1", status: "unresolved", ...issueBody });
        return Response.json({ ok: true });
      };
      const res = await routeSentryActionInteractivity(
        makeSelectRequest(sampleSelectPayload("r"), "intern-secret"),
        async () => new Response("fallback"),
        makeRuntime(fetchMock),
      );
      expect(res.status).toBe(200);
      expect(calls.filter((c) => c.url.includes("sentry.io") && c.method === "PUT")).toHaveLength(0);
    }
  });

  it.each([
    {
      op: "r" as const,
      expectedPut: { status: "resolved", statusDetails: {} },
      afterState: { status: "resolved", substatus: null, statusDetails: {} },
      doneText: "✅ 已解决",
      multicaStatus: "done",
    },
    {
      op: "rnr" as const,
      expectedPut: { status: "resolved", statusDetails: { inNextRelease: true } },
      afterState: { status: "resolved", substatus: null, statusDetails: { inNextRelease: true } },
      doneText: "🚀 下版已解决",
      multicaStatus: "done",
    },
    {
      op: "ae" as const,
      expectedPut: { status: "ignored", substatus: "archived_until_escalating", statusDetails: {} },
      afterState: { status: "ignored", substatus: "archived_until_escalating", statusDetails: {} },
      doneText: "📈 已归档(激增)",
      multicaStatus: "cancelled",
    },
    {
      op: "af" as const,
      expectedPut: { status: "ignored", substatus: "archived_forever", statusDetails: {} },
      afterState: { status: "ignored", substatus: "archived_forever", statusDetails: {} },
      doneText: "📦 已永久归档",
      multicaStatus: "cancelled",
    },
    {
      op: "a10" as const,
      expectedPut: { status: "ignored", substatus: "archived_until_condition_met", statusDetails: { ignoreCount: 10 } },
      afterState: { status: "ignored", substatus: "archived_until_condition_met", statusDetails: { ignoreCount: 10 } },
      doneText: "🔕 已归档(10次后)",
      multicaStatus: "cancelled",
    },
  ])(
    "executes real-payload write + read-back + Slack update + suppress_run Multica close for op=$op",
    async ({ op, expectedPut, afterState, doneText, multicaStatus }) => {
      const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
      let sentryGetCount = 0;
      const fetchMock: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        calls.push({ url, method, body });
        if (url.includes("sentry.io/api/0/organizations/moego-ey/issues/7603235679/")) {
          if (method === "GET") {
            sentryGetCount += 1;
            // Realistic Sentry payload: NO `organization` object, only `permalink` + `project.slug`.
            return Response.json({
              id: "7603235679",
              shortId: "ONLINE-BOOKING-CLIENT-WEB-223",
              permalink: "https://moego-ey.sentry.io/issues/7603235679/",
              project: { slug: "online-booking-client-web" },
              ...(sentryGetCount === 1 ? { status: "unresolved", substatus: "ongoing", statusDetails: {} } : afterState),
            });
          }
          return Response.json({ id: "7603235679", ...afterState });
        }
        if (url.includes("/api/issues/01a27c73-a136-7080-93e9-e76e3701539c") && method === "GET") {
          return Response.json({
            id: "01a27c73-a136-7080-93e9-e76e3701539c",
            workspace_id: "3c28e34d-5112-4b7b-bba0-2a4ec4d61b04",
            project_id: "76b3be44-d4c9-49bc-8ea6-93cee13fd4fd",
            status: "in_review",
          });
        }
        return Response.json({ ok: true });
      };

      const store = new MemoryThreadStore();
      const res = await routeSentryActionInteractivity(
        makeSelectRequest(sampleSelectPayload(op), "intern-secret"),
        async () => new Response("fallback"),
        makeRuntime(fetchMock, { store }),
      );
      expect(res.status).toBe(200);

      const putCall = calls.find((c) => c.url.includes("sentry.io") && c.method === "PUT");
      expect(putCall?.body).toEqual(expectedPut);
      // PUT already returned the confirmed target state -> skip redundant 2nd GET read-back.
      expect(sentryGetCount).toBe(1);

      const chatUpdate = calls.find((c) => c.url.endsWith("chat.update"));
      const updatedBlocks = chatUpdate?.body?.blocks as Array<{ type: string; elements?: Array<Record<string, unknown>> }>;
      const actionsRow = updatedBlocks.find((b) => b.type === "actions")!;
      expect(actionsRow.elements?.[0]?.action_id).toBe("fintech_forward_pr_review:moego-online-booking-client-web:1400");
      expect(actionsRow.elements?.[1]?.action_id).toBe(`${SENTRY_ACTION_DONE_PREFIX}:7603235679`);
      expect((actionsRow.elements?.[1]?.text as { text: string }).text).toBe(doneText);

      // Multica closed silently via PUT suppress_run=true with ZERO comment posts (never wakes agents).
      const multicaPut = calls.find((c) => c.url.includes("/api/issues/") && c.method === "PUT");
      expect(multicaPut?.body).toEqual({ status: multicaStatus, suppress_run: true });
      expect(calls.some((c) => c.url.includes("/comments"))).toBe(false);

      // Repeat click with DIFFERENT op on same message is blocked by message-scoped doneKey.
      calls.length = 0;
      const otherOp: SentryActionOp = op === "r" ? "af" : "r";
      const dupRes = await routeSentryActionInteractivity(
        makeSelectRequest(sampleSelectPayload(otherOp), "intern-secret"),
        async () => new Response("fallback"),
        makeRuntime(fetchMock, { store }),
      );
      expect(dupRes.status).toBe(200);
      expect(calls.some((c) => c.url.includes("sentry.io"))).toBe(false);
    },
  );

  it("falls back to bare /api/0/issues/<id>/ only on HTTP 5xx, and does not sync Multica when already in target state", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url.includes("/api/0/organizations/moego-ey/issues/")) {
        return new Response("eu_gateway_502", { status: 502 });
      }
      if (url.includes("/api/0/issues/7603235679/")) {
        return Response.json({
          id: "7603235679",
          shortId: "ONLINE-BOOKING-CLIENT-WEB-223",
          permalink: "https://moego-ey.sentry.io/issues/7603235679/",
          project: { slug: "online-booking-client-web" },
          status: "ignored",
          substatus: "archived_until_condition_met",
          statusDetails: { ignoreCount: 10 },
        });
      }
      return Response.json({ ok: true });
    };

    const res = await routeSentryActionInteractivity(
      makeSelectRequest(sampleSelectPayload("a10"), "intern-secret"),
      async () => new Response("fallback"),
      makeRuntime(fetchMock),
    );
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.url.includes("/api/0/issues/7603235679/"))).toBe(true);
    expect(calls.some((c) => c.url.includes("sentry.io") && c.method === "PUT")).toBe(false);
    expect(calls.some((c) => c.url.includes("multica.devops.moego.dev"))).toBe(false);
  });

  it("falls through wildcard 'all' sender config to owner ID and handles Sentry 403 / read-back mismatch", async () => {
    const rt = loadSentryActionRuntime({
      SLACK_PROGRESS_ALLOWED_SENDER_IDS: "all",
      RELAY_OWNER_SLACK_USER_ID: "U05GLCUAUTU",
      SENTRY_BASE_URL: "https://de.sentry.io/",
    });
    expect([...rt.allowedSenderIds]).toEqual(["U05GLCUAUTU"]);
    expect(rt.sentryBaseUrl).toBe("https://de.sentry.io");

    const ephemerals: Array<{ url: string; thread_ts?: string; text: string }> = [];
    let mode: "403" | "mismatch" = "403";
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("chat.postEphemeral") || url.includes("hooks.slack.com")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { text?: string; thread_ts?: string };
        ephemerals.push({ url, thread_ts: parsed.thread_ts, text: String(parsed.text ?? "") });
        return Response.json({ ok: true });
      }
      if (url.includes("sentry.io")) {
        if (method === "GET") {
          return Response.json({
            id: "7603235679",
            shortId: "ONLINE-BOOKING-CLIENT-WEB-223",
            permalink: "https://moego-ey.sentry.io/issues/7603235679/",
            project: { slug: "online-booking-client-web" },
            status: "unresolved",
          });
        }
        if (mode === "403") return new Response("forbidden", { status: 403 });
        return Response.json({ id: "7603235679", status: "unresolved" });
      }
      return Response.json({ ok: true });
    };

    const store = new MemoryThreadStore();
    await routeSentryActionInteractivity(
      makeSelectRequest(sampleSelectPayload("r"), "intern-secret"),
      async () => new Response("fallback"),
      makeRuntime(fetchMock, { store }),
    );
    expect(ephemerals[0]?.url).toContain("chat.postEphemeral");
    expect(ephemerals[0]?.thread_ts).toBe("1797470329.938399");
    expect(ephemerals[0]?.text).toContain("event:write");

    mode = "mismatch";
    await routeSentryActionInteractivity(
      makeSelectRequest(sampleSelectPayload("r"), "intern-secret"),
      async () => new Response("fallback"),
      makeRuntime(fetchMock, { store }),
    );
    expect(ephemerals[1]?.url).toContain("chat.postEphemeral");
    expect(ephemerals[1]?.thread_ts).toBe("1797470329.938399");
    expect(ephemerals[1]?.text).toContain("回读状态与预期不一致");
    expect(matchesSentryTargetState({ status: "resolved", statusDetails: { inNextRelease: true } }, "r")).toBe(false);
    expect(matchesSentryTargetState({ status: "resolved", statusDetails: { inRelease: "2.24.0" } }, "rnr")).toBe(true);
    expect(matchesSentryTargetState({ status: "ignored", substatus: "archived_until_escalating", statusDetails: { ignoreCount: 10 } }, "ae")).toBe(false);
    expect(replaceSentrySelectWithDone([], `${SENTRY_ACTION_PREFIX}:1`, "1", "r")).toBeUndefined();
  });

  it("falls back to response_url when threaded chat.postEphemeral fails", async () => {
    const urls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("chat.postEphemeral")) {
        return Response.json({ ok: false, error: "not_in_channel" });
      }
      return Response.json({ ok: true });
    };
    const res = await routeSentryActionInteractivity(
      makeSelectRequest(sampleSelectPayload("r", { userId: "U_UNAUTH" }), "intern-secret"),
      async () => new Response("fallback"),
      makeRuntime(fetchMock),
    );
    expect(res.status).toBe(200);
    expect(urls.some((u) => u.endsWith("chat.postEphemeral"))).toBe(true);
    expect(urls.some((u) => u.includes("hooks.slack.com"))).toBe(true);
  });
});
