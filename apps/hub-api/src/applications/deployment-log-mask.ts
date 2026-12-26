/**
 * What a token with `read:logs` but not `read:secrets` sees of an app's deployment (build and deploy) logs: the container-log mask
 * (log-mask.ts) plus what build output adds to it. A kept deployment log can be months old and hold a value that was rotated since, which
 * the hub no longer knows, so whatever is assigned to a secret-looking name (`KEY=…`, `password: …`, `--build-arg X_TOKEN=…`) is hidden
 * too, as are private key blocks and a token used as the user of a URL.
 */
import { MASK, MIN_MASKED_LENGTH, maskLogText, plainLogText, plainTextWith } from "./log-mask";

/** A stored deployment log is cut at 65,000 or 65,536 characters (a few lines of its own text may stand before the cut). */
const CUT_FROM = 65_000;
const CUT_MARK = "\n…(truncated)";

const SECRET_WORD = /passw(?:or)?d|passphrase|secret|token|api[_.-]?key|private[_.-]?key|access[_.-]?key|credential|authorization|(?:^|[_.-])(?:pass|pwd|auth|key|dsn)(?:$|[_.-])/i;
const CAMEL_KEY = /[a-z0-9](?:Key|Pass|Pwd|Auth)$/;
// the lookbehind lets a match start only where a name starts, which keeps a long run without `=` or `:` linear
const ASSIGNED = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\\?["']?[ \t]*(?::=|=|:(?!\/\/))[ \t]*/g;
const FLAG = /(?<![A-Za-z0-9_-])(--[A-Za-z0-9-]+)[ \t]+(?!-)/g;
const VALUE = /((?:(?:Basic|Bearer|Token|ApiKey)[ \t]+)?)("(?:\\.|[^"\\\n])*"?|'[^'\n]*'?|[^\s"'][^\s]*)/iy;
/** Already hidden, or only the name of a variable: nothing to hide. */
const HARMLESS = /^["']?(?:••••|•••|\*+|<redacted>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)?["']?[,;]?$/;
const PRIVATE_KEY = /-----BEGIN[A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z ]{0,40}PRIVATE KEY-----|$)/g;
const URL_TOKEN_USER = /\b(https?:\/\/)[^\s/@:]{8,}@/gi;

/** Does a variable, header or field of this name hold a secret? */
export const isSecretName = (name: string): boolean => SECRET_WORD.test(name) || CAMEL_KEY.test(name);

/** The value of every secret-looking assignment or command-line flag replaced by MASK. */
export function maskSecretAssignments(text: string): string {
  const found: { from: number; to: number }[] = [];
  for (const pattern of [ASSIGNED, FLAG]) {
    for (const m of text.matchAll(pattern)) {
      const name = m[1]!;
      // `--password-stdin` and `--token-file` are followed by something else than the secret
      if (!isSecretName(name) || /-(?:stdin|file)$/i.test(name)) continue;
      VALUE.lastIndex = m.index! + m[0].length;
      const value = VALUE.exec(text);
      if (!value || HARMLESS.test(value[2]!)) continue;
      const from = value.index + value[1]!.length;
      found.push({ from, to: from + value[2]!.length });
    }
  }
  if (!found.length) return text;
  found.sort((a, b) => a.from - b.from);
  let out = "";
  let at = 0;
  for (const { from, to } of found) {
    if (to <= at) continue;
    if (from >= at) out += text.slice(at, from) + MASK;
    at = to;
  }
  return out + text.slice(at);
}

/** A line that ends with the first part of a known value (the log was cut inside it) loses that part. */
export function maskCutValue(line: string, values: readonly string[]): string {
  for (const v of values) {
    const at = line.lastIndexOf(v.slice(0, MIN_MASKED_LENGTH));
    if (at >= 0 && line.length - at < v.length && v.startsWith(line.slice(at))) return line.slice(0, at) + MASK;
  }
  return line;
}

/** Hide what a cut left of a value: the half line before the agent's truncation mark, and a value broken off where the hub cut the log. */
function maskCuts(text: string, values: readonly string[]): string {
  let out = text;
  const mark = out.lastIndexOf(CUT_MARK);
  if (mark >= 0) out = out.slice(0, out.lastIndexOf("\n", mark - 1) + 1) + out.slice(mark + 1);
  if (out.length < CUT_FROM) return out;
  const start = out.lastIndexOf("\n", CUT_FROM) + 1;
  return out.slice(0, start) + plainTextWith(out.slice(start), values).split("\n").map((line) => maskCutValue(line, values)).join("\n");
}

/** A deployment log, or any other free text of a deployment, as a caller without `read:secrets` may see it. */
export function maskDeploymentText(text: string, values: readonly string[]): string {
  const known = maskLogText(maskCuts(text, values), values);
  return maskSecretAssignments(known.replace(PRIVATE_KEY, MASK).replace(URL_TOKEN_USER, `$1${MASK}@`));
}

/**
 * A deployment log as it is stored, so that a value a build prints reaches neither the database, nor its backups, nor a reader: the values the
 * app was started with, URL credentials, bearer tokens and private keys are hidden for everybody. Whatever is only named like a secret stays
 * (it may be what the owner looks for) and is hidden when a caller without `read:secrets` reads it. `values` null: they could not be read, so
 * the names have to do. A log with nothing to hide is stored as it is, with its colours.
 */
export function storedDeploymentText(text: string, values: readonly string[] | null): string {
  const hidden = values ? maskLogText(maskCuts(text, values), values).replace(PRIVATE_KEY, MASK).replace(URL_TOKEN_USER, `$1${MASK}@`) : maskDeploymentText(text, []);
  return hidden === plainLogText(text) ? text : hidden;
}

/**
 * The fields of a deployment answer that are ids, codes or names the hub itself writes. EVERY other string is masked, so a field added
 * to the answer later is masked until someone lists it here on purpose.
 */
const UNMASKED_FIELDS = new Set(["id", "appId", "status", "kind", "field", "commitSha", "treeSha", "runServerId", "trigger", "requestedBy", "rollout", "note", "code", "failureReason", "failureEvidence"]);

/** Config changes whose value is a file or a command someone wrote: a secret in it need not look like one, so the values are hidden whole. */
const WRITTEN_FIELDS = new Set(["composeFile", "buildCommand", "nixpacksInstallCmd", "nixpacksBuildCmd", "nixpacksStartCmd", "healthCmd", "preDeployHook", "postDeployHook"]);

/** A deployment row (list or detail) with its free text masked: logs, commit message, config changes and the rest. */
export function maskDeploymentRow<T>(row: T, values: readonly string[]): T {
  const walk = (v: unknown, key: string): unknown => {
    if (typeof v === "string") return UNMASKED_FIELDS.has(key) ? v : maskDeploymentText(v, values);
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (!v || typeof v !== "object" || v instanceof Date) return v;
    const written = key === "configChanges" && WRITTEN_FIELDS.has((v as { field?: string }).field ?? "");
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, written && (k === "before" || k === "after") && typeof x === "string" ? MASK : walk(x, k)]));
  };
  return walk(row, "") as T;
}
