import type { RelayConfig } from "./config.js";

// No matched fragments or upstream error bodies may reach logs, callbacks or alerts.
const patterns = [
  /-----BEGIN (?:[\w-]+ )*PRIVATE KEY-----/iu,
  /(?:xox[baprsce]-|xapp-|xoxe(?:\.xox[bp])?-)[\w-]{10,}/iu,
  /https:\/\/hooks\.slack(?:-gov)?\.com\/(?:services|actions|triggers)\/[^\s]+/iu,
  /(?:gh[pousr]_|github_pat_)[\w-]{16,}/iu,
  /(?:AKIA|ASIA)[A-Z0-9]{16}/u,
  /(?:sk-(?:proj-|ant-)?|[sr]k_(?:live|test)_|whsec_)[\w-]{12,}/iu,
  /Bearer\s+[\w.~+/=-]{8,}/iu,
  /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/u,
  /https?:\/\/[^\s/:"']+:[^\s/"'@]+@/iu,
  /(?:password|passwd|secret(?:_access_key)?|token|api[_-]?key|authorization)["']?\s*[:=]\s*["']?[\w./+=-]{8,}/iu,
];

export function hasSecret(text: string, c?: RelayConfig): boolean {
  if (patterns.some(pattern => pattern.test(text))) return true;
  if (!c) return false;
  // Credentials generated locally may have no recognizable provider prefix.
  const secrets = [c.chief?.callbackToken, c.chief?.reviewToken, c.multicaApiToken,
    c.slackReactionToken, c.signingSecret, c.chief?.botToken, c.kvRestApiToken,
    c.queueToken, c.queueCurrentSigningKey, c.queueNextSigningKey, c.progressRoute?.signingSecret,
    c.progressRoute?.slackReactionToken];
  return secrets.some(value => value && value.length >= 8 && text.includes(value));
}

export function assertSafe(text: string, c?: RelayConfig): void {
  if (hasSecret(text, c)) throw new Error("secret_blocked");
}
