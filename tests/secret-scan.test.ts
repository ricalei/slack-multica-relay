import { describe, expect, it } from "vitest";
import { hasSecret, assertSafe } from "../src/secret-scan.js";

describe("outbound gate", () => {
  const value = "A".repeat(36);
  it.each(["xoxb-", "xoxp-", "xapp-", "github_pat_", "ghp_", "ghs_", "sk-proj-", "sk-",
    "sk_live_", "rk_test_", "whsec_", "Bearer ", "bEaReR\t", "AKIA", "ASIA",
    "-----BEGIN OPENSSH PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----",
    "https://hooks.slack.com/services/T1/", "https://user:pass@example.net/", "api_key=",
    "eyJ" + value + "." + value + "."])("blocks %s without echoing the secret", (prefix) => {
    const token = prefix.startsWith("A") ? prefix + value.slice(0,16) : prefix + value;
    expect(hasSecret("摘要 " + token)).toBe(true);
    expect(() => assertSafe(token)).toThrow(/^secret_blocked$/);
  });
  it("keeps ordinary task text and IDs", () => {
    expect(hasSecret("PR https://github.com/x/y/pull/1, update token cache, id " + value)).toBe(false);
  });
});
