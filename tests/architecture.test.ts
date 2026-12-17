import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const NEW_FILE_MAX_LINES = 500;
const GRANDFATHERED_LINE_CAPS: Record<string, number> = {
  "src/http.ts": 620,
};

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
  it("keeps new src/api modules <= 500 lines and enforces ratchet caps on legacy files", () => {
    const files = [...walkTsFiles(join(ROOT, "src")), ...walkTsFiles(join(ROOT, "api"))];
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const lines = readFileSync(file, "utf8").split(/\r?\n/).length;
      const cap = GRANDFATHERED_LINE_CAPS[rel] ?? NEW_FILE_MAX_LINES;
      if (lines > cap) violations.push(`${rel}: ${lines} lines > cap ${cap}`);
    }
    expect(violations).toEqual([]);
  });

  it("forbids src/ modules from importing api/ handlers", () => {
    const violations: string[] = [];
    for (const file of walkTsFiles(join(ROOT, "src"))) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const content = readFileSync(file, "utf8");
      if (/from\s+["']\.\.\/api\//.test(content)) {
        violations.push(`${rel} reverse-imports ../api/`);
      }
    }
    expect(violations).toEqual([]);
  });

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
