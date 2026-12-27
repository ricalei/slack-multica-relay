import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const SECRET_PATTERNS = [
  /\bxox[bpa]-[0-9A-Za-z-]{10,}/,
  /\bgh[po]_[0-9A-Za-z]{20,}/,
  /\bgithub_pat_[0-9A-Za-z_]{20,}/,
];

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("architecture guardrails", () => {
  it("enforces import cycles, entry reachability, length budgets and layer direction", () => {
    const result = spawnSync(process.execPath, [join(ROOT, "scripts/check-arch.mjs")], {
      cwd: ROOT, encoding: "utf8", timeout: 10_000,
    });
    if (result.error) throw result.error;
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 15_000);

  it("forbids hardcoded secret token prefixes in src/ and api/", () => {
    const files = [...walkTsFiles(join(ROOT, "src")), ...walkTsFiles(join(ROOT, "api"))];
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const content = readFileSync(file, "utf8");
      for (const pat of SECRET_PATTERNS) {
        if (pat.test(content)) violations.push(`${rel} matched ${pat}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
