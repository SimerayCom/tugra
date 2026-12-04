/** Line-by-line checks for the raw .env editor. Mirrors parseDotenv's reading (comments, `export `, first `=`, quoted values that may
 *  span lines) and reports, per 1-based line, what would go wrong. Errors block Apply; warnings are only shown. */

export type DotenvIssueKind = "no_equals" | "empty_key" | "invalid_key" | "duplicate_key" | "unterminated" | "whitespace";

export interface DotenvIssue {
  line: number;
  kind: DotenvIssueKind;
  severity: "error" | "warning";
  key?: string;
}

/** A key the env file can carry: letters, digits, `_`, `.` and `-`, not starting with a digit, `.` or `-`. */
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** The index of the quote that closes a value opened with `q`, or -1. A double-quoted value honours backslash escapes. */
function closingQuote(s: string, q: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (q === '"' && s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === q) return i;
  }
  return -1;
}

export function lintDotenv(text: string): DotenvIssue[] {
  const lines = text.split("\n");
  const issues: DotenvIssue[] = [];
  const seen = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, "");
    const lineNo = i + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const body = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
    const eq = body.indexOf("=");
    if (eq === -1) {
      issues.push({ line: lineNo, kind: "no_equals", severity: "error" });
      continue;
    }
    const rawKey = body.slice(0, eq);
    const key = rawKey.trim();
    if (!key) {
      issues.push({ line: lineNo, kind: "empty_key", severity: "error" });
    } else if (!KEY_RE.test(key)) {
      issues.push({ line: lineNo, kind: "invalid_key", severity: "error", key });
    } else if (seen.has(key)) {
      issues.push({ line: lineNo, kind: "duplicate_key", severity: "error", key });
    } else {
      seen.set(key, lineNo);
    }
    const afterEq = raw.slice(raw.indexOf("=") + 1);
    const value = afterEq.trimStart();
    const q = value[0];
    if (q === '"' || q === "'") {
      // a quoted value may continue on the following lines until its closing quote
      let close = closingQuote(value, q, 1);
      let j = i;
      while (close === -1 && j + 1 < lines.length) {
        j++;
        close = closingQuote(lines[j], q, 0);
      }
      if (close === -1) {
        issues.push({ line: lineNo, kind: "unterminated", severity: "error", key: key || undefined });
        break; // the rest of the file is inside the open quote
      }
      i = j;
      continue;
    }
    if (rawKey !== rawKey.trim() || (value.length > 0 && /\s$/.test(raw)) || /^\s/.test(raw)) {
      issues.push({ line: lineNo, kind: "whitespace", severity: "warning", key: key || undefined });
    }
  }
  return issues;
}
