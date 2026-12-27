import { hasSecret } from "./secret-scan.js";
import { clipText } from "./dm-followup-card.js";

function shorten(text: string, max: number): string {
  const clipped = clipText(text, max);
  if (!clipped.endsWith("…")) return clipped;
  const boundary = Math.max(...["。", "！", "？", "；", "，", ". "].map(mark => clipped.lastIndexOf(mark)));
  return boundary >= max * 0.65 ? clipped.slice(0, boundary + 1) + "…" : clipped;
}

function cleanLine(input: string): string {
  if (/<!--|-->|`{3,}|~{3,}|-----BEGIN |-----END /u.test(input)) return "";
  const line = input.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/gu, " ")
    .replace(/^\s*(?:[-+*>]\s+|\d+[.)]\s+)/u, "")
    .replace(/!?\[([^\][\n]*)\]\(https?:\/\/[^)]*\)/giu, "$1")
    .replace(/<?https?:\/\/[^\s<>，。；]+>?/giu, "")
    .replace(/[*`]/gu, "").trim();
  if (hasSecret(line) || /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s/:"']+:[^\s/"'@]+@/iu.test(line) ||
      /(?:password|passwd|secret|token|(?:api|private|signing|access)[_-]?key|authorization|cookie|密码|密钥)["']?\s*[:=：]|Bearer\s+\S+|relay-(?:message|payload|thread):/iu.test(line))
    return "";
  if (/^(?:[-=|_\s]+|[（(]?无摘要[）)]?|N\/A|(?:链接|来源|去重键|要求|交付|Issue Key|代表样本|归属路由)[：:].*)$/iu.test(line))
    return "";
  return line;
}

// Read only the human-facing fields of a verdict. Other JSON, code and hidden relay markers stay out.
function plainSummary(raw: string): string {
  if (!raw.includes('"plain_summary"')) return "";
  try {
    const value = JSON.parse(raw)?.plain_summary;
    return (typeof value === "string" ? [value] : [value?.what_happened, value?.is_product_bug, value?.next_action])
      .filter((v): v is string => typeof v === "string").map(cleanLine).filter(Boolean).join(" ");
  } catch {
    return "";
  }
}

function prose(raw: string, comment = false) {
  let plain = "";
  const lines: string[] = [];
  const visible = raw.replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gu, "\n")
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, "\n")
    .replace(/(`{3,}|~{3,})(?:json)?[ \t]*\n?([\s\S]*?)(?:\1|$)/giu, (_, _fence, code: string) => {
      if (comment) plain ||= plainSummary(code);
      return "\n";
    });
  let depth = 0;
  const json: string[] = [];
  for (const row of visible.split(/\r?\n/u)) {
    const text = row.trim();
    if (!text) continue;
    // A lone numeric array is JSON. A prefix like "[1] paid" or "[2026-12-22] paid" is prose.
    if (depth || /^(?:\{|\[\s*(?:$|["{]|\d+\s*(?:,|\]\s*$)))/u.test(text)) {
      // Count only structural delimiters, avoiding repeated JSON.parse on large nested packets.
      if (comment) json.push(text);
      for (const char of text.replace(/"(?:\\.|[^"\\])*"/gu, "")) {
        if (char === "{" || char === "[") depth++;
        if (char === "}" || char === "]") depth = Math.max(0, depth - 1);
      }
      if (!depth && comment) {
        plain ||= plainSummary(json.join("\n"));
        json.length = 0;
      }
      continue;
    }
    if (/^(?:["'][^"']+["']\s*:|[{}\[\],]+\s*$)/u.test(text)) continue;
    const line = cleanLine(text);
    if (line) lines.push(line);
  }
  return { lines, plain };
}

export function extractIssueDescriptionSummary(description: string, max = 180): string {
  const preferred: string[] = [], fallback: string[] = [];
  let section: string[] | undefined = fallback;
  for (const line of prose(description).lines) {
    const heading = line.replace(/^#{1,6}\s*/u, "");
    const core = /^(?:上游已核实事实摘要|告警现象|问题摘要|现象|影响面)(?:[（(][^）)]*[）)])?\s*(?:[：:]\s*(.*)|$)/u.exec(heading);
    if (core) {
      section = preferred;
      if (core[1]) preferred.push(core[1]);
    } else if (line.startsWith("#")) {
      section = /^(?:定位任务|FinTech\s*避坑准则索引|.*(?:源码切片|诊断扩展字段|Breadcrumbs|坐标与业务实体))/iu.test(heading)
        ? undefined : fallback;
    } else {
      section?.push(line);
    }
  }
  return shorten((preferred.length ? preferred : fallback).join(" "), max);
}

type SummaryComment = { content: string; created_at?: string };
function commentSummary(text: string): string {
  const { lines, plain } = prose(text, true);
  const body = lines.map(line => line.replace(/^#{1,6}\s*/u, ""))
    .filter(line => !/^(?:已?收到|好的?|OK|谢谢|已读|已接单|正在(?:排查|分析|处理)中?|排查中|处理中|稍等|同步进展|已转交|已知悉|进行中|[+]?1|LGTM)[\s!！.。…]*$/iu.test(line));
  const conclusion = body.findIndex(line => /^一句话结论(?:[：:\s]|$)/u.test(line));
  if (conclusion >= 0) {
    const value = body[conclusion].replace(/^一句话结论\s*[：:]?\s*/u, "") || body[conclusion + 1];
    if (value) return value;
  }
  const what = body.find(line => /^(?:①\s*)?发生了什么[：:]/u.test(line));
  if (what) return [what, body.find(line => /^(?:②\s*)?(?:结论|像不像产品\s*Bug|是否产品问题)[：:]/iu.test(line))]
    .filter(Boolean).join(" ");
  const summary = body.find(line => /^(?:plain_summary|结论)[：:]/iu.test(line));
  return summary?.replace(/^[^：:]+[：:]\s*/u, "") || plain || body.join(" ");
}

export function recentCommentSummaries(comments: readonly SummaryComment[], count: number, max: number): string[] {
  const latest = comments.filter(c => typeof c?.content === "string" && c.content.trim()).reverse();
  if (latest.every(c => Number.isFinite(Date.parse(c.created_at ?? ""))))
    latest.sort((a, b) => Date.parse(b.created_at!) - Date.parse(a.created_at!));
  const summaries = new Set<string>();
  for (const comment of latest) {
    const summary = shorten(commentSummary(comment.content), max);
    if (/[\p{L}\p{N}]/u.test(summary)) summaries.add(summary);
    if (summaries.size === count) break;
  }
  return [...summaries];
}

export function extractLatestCommentSummary(comments: readonly SummaryComment[]): string {
  return recentCommentSummaries(comments, 1, 200)[0] ?? "";
}
