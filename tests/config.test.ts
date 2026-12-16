import { describe, expect, it } from "vitest";
import { loadRelayConfig } from "../src/config.js";

const env = {
  SLACK_SIGNING_SECRET: "test",
  SLACK_TEAM_ID: "T1",
  SLACK_ALLOWED_CHANNEL_IDS: "C1",
  SLACK_REACTION_NAME: "eyes",
  RELAY_OWNER_SLACK_USER_ID: "U1",
  SLACK_TARGET_USER_IDS: "U1",
  SLACK_USER_TOKEN: "test",
  MULTICA_API_BASE_URL: "https://multica.test",
  MULTICA_API_TOKEN: "test",
  MULTICA_WORKSPACE_ID: "ws",
  MULTICA_PROJECT_ID: "project",
  MULTICA_AGENT_ID: "agent",
  KV_REST_API_URL: "https://kv.test",
  KV_REST_API_TOKEN: "test",
  QSTASH_TOKEN: "test",
  QSTASH_CURRENT_SIGNING_KEY: "test",
  QSTASH_NEXT_SIGNING_KEY: "test",
  RELAY_CONSUMER_URL: "https://relay.test/api/queue/consume",
};

describe("Chief configuration", () => {
  const enabled = {
    ...env, CHIEF_LEDGER_ENABLED: "true", MULTICA_CHIEF_WORKSPACE_ID: "ws",
    MULTICA_CHIEF_PROJECT_ID: "private", MULTICA_CHIEF_AGENT_ID: "chief",
    SLACK_BUG_BOT_USER_ID: "UBUG", SLACK_BOT_TOKEN: "bot", MULTICA_BUG_WORKSPACE_ID: "ws",
    MULTICA_BUG_PROJECT_ID: "bug-project", MULTICA_BUG_AGENT_ID: "bug",
    CHIEF_CALLBACK_TOKEN: "a".repeat(40), CHIEF_REVIEW_CALLBACK_TOKEN: "b".repeat(40),
  };
  it("ignores stale settings while off and isolates the new agent", () => {
    expect(loadRelayConfig(env).chief).toBeUndefined();
    expect(loadRelayConfig({ ...enabled, CHIEF_LEDGER_ENABLED: "false", MULTICA_CHIEF_AGENT_ID: "bug" }).chief).toBeUndefined();
    expect(loadRelayConfig(enabled).chief?.multicaAssigneeId).toBe("chief");
  });
  it.each([{ CHIEF_LEDGER_ENABLED: "yes" }, { MULTICA_CHIEF_AGENT_ID: "" },
    { MULTICA_CHIEF_PROJECT_ID: "project" }, { MULTICA_CHIEF_AGENT_ID: "bug" },
    { MULTICA_CHIEF_AGENT_ID: "agent" }, { CHIEF_CALLBACK_TOKEN: "b".repeat(40) },
    { CHIEF_REVIEW_CALLBACK_TOKEN: "weak" }])("rejects unsafe config %j", (change) => {
    expect(() => loadRelayConfig({ ...enabled, ...change })).toThrow();
  });
});

describe("Relay owner configuration", () => {
  it("loads one explicit owner independently of mention targets", () => {
    expect(loadRelayConfig({ ...env, RELAY_OWNER_SLACK_USER_ID: " U2 " }).ownerSlackUserId).toBe("U2");
  });
  it("fails closed when the owner is missing", () => {
    expect(() => loadRelayConfig({ ...env, RELAY_OWNER_SLACK_USER_ID: "" })).toThrow("relay_not_configured");
  });
  it.each(["U1,U2", "U1 U2", "S1", "rica"])("rejects an invalid owner: %s", (owner) => {
    expect(() => loadRelayConfig({ ...env, RELAY_OWNER_SLACK_USER_ID: owner })).toThrow("invalid_identifier");
  });
});

describe("release approval configuration", () => {
  it("keeps the feature disabled when the full triplet is absent", () => {
    const config = loadRelayConfig(env);
    expect(config.releaseApprovalChannelId).toBeUndefined();
    expect(config.releaseApprovalAppId).toBeUndefined();
    expect(config.releaseApprovalBotId).toBeUndefined();
  });

  it("loads the complete trusted Slack source", () => {
    const config = loadRelayConfig({
      ...env,
      SLACK_RELEASE_APPROVAL_CHANNEL_ID: " C08HV4GTJ2D ",
      SLACK_RELEASE_APPROVAL_APP_ID: " A080YA0KTJ9 ",
      SLACK_RELEASE_APPROVAL_BOT_ID: " B081PVALKC0 ",
    });
    expect(config).toMatchObject({
      releaseApprovalChannelId: "C08HV4GTJ2D",
      releaseApprovalAppId: "A080YA0KTJ9",
      releaseApprovalBotId: "B081PVALKC0",
    });
  });

  it.each([
    ["channel only", { SLACK_RELEASE_APPROVAL_CHANNEL_ID: "C08HV4GTJ2D" }],
    ["app only", { SLACK_RELEASE_APPROVAL_APP_ID: "A080YA0KTJ9" }],
    ["bot only", { SLACK_RELEASE_APPROVAL_BOT_ID: "B081PVALKC0" }],
    [
      "channel and app",
      {
        SLACK_RELEASE_APPROVAL_CHANNEL_ID: "C08HV4GTJ2D",
        SLACK_RELEASE_APPROVAL_APP_ID: "A080YA0KTJ9",
      },
    ],
  ])("fails closed for partial configuration: %s", (_name, partial) => {
    expect(() => loadRelayConfig({ ...env, ...partial })).toThrow(
      "invalid_release_approval_config",
    );
  });
});

describe("bot mention review configuration", () => {
  it("fails closed by default (empty user-proxy sender list and empty bot/app allowlists)", () => {
    const config = loadRelayConfig(env);
    expect(config.allowUserProxyBots).toBe(true);
    expect(config.userProxyAllowedSenderIds.size).toBe(0);
    expect(config.allowAllBots).toBe(false);
    expect(config.allowedBotIds.size).toBe(0);
    expect(config.allowAllApps).toBe(false);
    expect(config.allowedAppIds.size).toBe(0);
    expect(config.blockedBotIds.size).toBe(0);
    expect(config.blockedAppIds.size).toBe(0);
  });

  it("parses user-proxy member allowlist, bot/app allowlists, blocklists, and kill-switch", () => {
    const config = loadRelayConfig({
      ...env,
      SLACK_ALLOW_USER_PROXY_BOTS: "false",
      SLACK_USER_PROXY_ALLOWED_SENDER_IDS: "U2, W3",
      SLACK_ALLOWED_BOT_IDS: "B1, B2",
      SLACK_ALLOWED_APP_IDS: "all",
      SLACK_BLOCKED_BOT_IDS: "BSELF",
      SLACK_BLOCKED_APP_IDS: "ASELF",
    });
    expect(config.allowUserProxyBots).toBe(false);
    expect([...config.userProxyAllowedSenderIds]).toEqual(["U2", "W3"]);
    expect([...config.allowedBotIds]).toEqual(["B1", "B2"]);
    expect(config.allowAllApps).toBe(true);
    expect([...config.blockedBotIds]).toEqual(["BSELF"]);
    expect([...config.blockedAppIds]).toEqual(["ASELF"]);
  });

  it("rejects invalid boolean, wrong prefixes, 'all' for proxy senders, or malformed identifiers", () => {
    expect(() => loadRelayConfig({ ...env, SLACK_ALLOW_USER_PROXY_BOTS: "yes" })).toThrow("invalid_boolean");
    expect(() => loadRelayConfig({ ...env, SLACK_USER_PROXY_ALLOWED_SENDER_IDS: "all" })).toThrow("invalid_identifier");
    expect(() => loadRelayConfig({ ...env, SLACK_USER_PROXY_ALLOWED_SENDER_IDS: "B12345" })).toThrow("invalid_identifier");
    expect(() => loadRelayConfig({ ...env, SLACK_ALLOWED_BOT_IDS: "bad-id" })).toThrow("invalid_identifier");
    expect(() => loadRelayConfig({ ...env, SLACK_ALLOWED_BOT_IDS: "U12345" })).toThrow("invalid_identifier");
    expect(() => loadRelayConfig({ ...env, SLACK_BLOCKED_BOT_IDS: "U12345" })).toThrow("invalid_identifier");
    expect(() => loadRelayConfig({ ...env, SLACK_ALLOWED_APP_IDS: "B12345" })).toThrow("invalid_identifier");
    expect(() => loadRelayConfig({ ...env, SLACK_BLOCKED_APP_IDS: "B12345" })).toThrow("invalid_identifier");
  });
});
