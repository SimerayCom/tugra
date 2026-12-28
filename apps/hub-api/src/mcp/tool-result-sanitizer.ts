/**
 * Sanitize an MCP tool result before it is handed to a third-party AI client (Claude Desktop, ChatGPT,
 * an IDE …) as conversation context, with a Tugra-specific secret field-name set. This is defense-in-depth:
 * the tool catalog is curated to never return decrypted secret values in the first place (env is key-names
 * only, no presigned-URL tools), but the MCP layer bypasses the per-controller RedactSecretsInterceptor, so
 * we redact here too.
 *
 * - Named secret fields are nulled (never leak a secret value / credential-bearing URL into LLM context).
 * - Strings, and the names of an object (an app's variable or label names are somebody's text too), have code fences neutralized (a tool
 *   result must not be able to open an instruction block, prompt-injection defense), lose characters a person cannot see, and are truncated.
 * - Unless the caller may read secrets, credentials inside any string are masked, whatever the field is called: URL credentials, bearer tokens,
 *   private keys, what is assigned to a secret-looking name, and tokens known by their form.
 * - A depth guard prevents a pathological/circular structure from blowing the stack.
 * - A result has a size limit: the longest lists are cut, and the answer says so (see fitToolResult).
 */

import { maskDeploymentText, isSecretName } from "../applications/deployment-log-mask";
import { MASK, plainLogText } from "../applications/log-mask";

// Targeted secret / credential-bearing field names (NOT generic ones like `value`/`key`/`token`, which
// would over-redact legitimate metric/label fields). Aligned with the fields the REST layer redacts via
// RedactSecretsInterceptor plus credential-bearing URL fields reserved for later phases.
const SECRET_FIELD_NAMES = new Set([
  "webhookSecret",
  "dnsCredsEnc",
  "credsEnc",
  "dnsCredsB64",
  "sshPrivateKey",
  "privateKey",
  "password",
  "dbPassword",
  "registryPassword",
  "tokenHash",
  "encryptedValue",
  "envValue",
  // credential-bearing URLs (presigned S3 / migration export) — reserved for later phases, redacted now
  "exportUrl",
  "presignedUrl",
  "downloadUrl",
  "shareUrl",
  "migrationUrl",
  // a managed DB's connection string embeds its password; username is the other half. The DatabaseView
  // exposes both to a writer, and the MCP read path bypasses the REST RedactSecretsInterceptor, so a
  // read-SCOPED PAT (still owned by a writer) would otherwise read the DB password out of connectionUri.
  "connectionUri",
  "publicUri",
  "username",
  // app config that carries inline secrets / grants write-equivalent power, and must not reach a
  // read-scoped MCP client: the raw compose file (may embed env/secrets), docker run options (can
  // mount host paths / inject env), and the deploy webhook token.
  "composeFile",
  "dockerOptions",
  "preDeployCommand",
  "postDeployCommand",
  "inlineDockerfile", // an inline Dockerfile can embed tokens
  "resolvedCompose", // the resolved compose preview (repo content; redacted but never needed by an MCP client)
  "webhookToken",
  // operator custom container labels: values can be tokens (e.g. a monitoring/auth key), writer-only in the app view.
  "customLabels",
  // Coolify hub takeover (sealed secrets): the wrapped per-run private key, the stored import-session key and snapshot, and any sealed envelope.
  "recipientKeyEnc",
  "recipientKey",
  "sessionKeyEnc",
  "snapshotEnc",
  "sealed",
  "envelope",
]);

/** A text field called like a secret holds one, also when nobody listed it above. A field that only counts, names or locates one (`secretId`,
 *  `publicKey`, `hasToken`) does not end like this or is no text. */
const SECRET_FIELD_END = /(?:password|passphrase|secret|token|api_?key|private_?key|access_?key|credentials?|authorization)$/i;
/** What a preview hands out to be sent back: it opens nothing by itself. */
const CONFIRM_FIELD = "confirmToken";
/** The hub's own sentence about that value. */
const CONFIRM_HINT_FIELD = "confirmHint";

const MAX_STRING_LEN = 2000;
const MAX_NAME_LEN = 200;
const MAX_DEPTH = 8;
/** The largest answer of a tool, in characters: more than an agent can use, and it would push what the person asked for out of its context. */
export const MAX_RESULT_LEN = 256 * 1024;

export interface SanitizeOptions {
  /** Mask credentials found inside string values. Off only for a caller whose scopes let it read secrets (the raw log tools). */
  maskCredentials?: boolean;
}

// Characters that change nothing a person sees and that a model still reads: zero-width characters, direction overrides, soft hyphens,
// variation selectors (but the one that makes an emoji) and the invisible copy of ASCII. They hide instructions, and split a secret from its mask.
const INVISIBLE = /[\u00ad\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufe00-\ufe0e\ufeff]|[\u{e0000}-\u{e007f}]|[\u{e0100}-\u{e01ef}]/gu;

// The two joiners belong to real text (Persian and Indic words, joined emoji): there, one stands between two characters that are not ASCII.
const STRAY_JOINER = /[\u200c\u200d]{2,}|(?<=^|[\0-\u007f])[\u200c\u200d]|[\u200c\u200d](?=$|[\0-\u007f])/gu; // eslint-disable-line no-control-regex

// Tokens that are recognised by their form alone. Each starts where a word starts and has a fixed beginning, which keeps a long run linear.
const KNOWN_TOKEN =
  /(?<![A-Za-z0-9_-])(?:tugra_pat_[A-Za-z0-9_-]{12,}|gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gl(?:pat|dt|rt)-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=]{16,}|A[KS]IA[A-Z0-9]{16}(?![A-Za-z0-9])|xox[abeprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,}|dckr_pat_[A-Za-z0-9_-]{16,}|sk-(?:ant|proj|svcacct)-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;

/** `text` without what cannot be seen, and unable to open a markdown/instruction fence in the model's context (``` becomes '''). */
const visibleText = (text: string): string => text.replace(INVISIBLE, "").replace(STRAY_JOINER, "").split("```").join("'''");

function sanitizeString(s: string, opts: SanitizeOptions): string {
  let out = visibleText(s);
  if (opts.maskCredentials !== false) {
    const masked = maskDeploymentText(out, []).replace(KNOWN_TOKEN, MASK); // before the cut, so a half-cut URL is not missed
    if (masked !== plainLogText(out)) out = masked; // nothing to hide: a script or a command keeps its colour codes
  }
  if (out.length > MAX_STRING_LEN) out = out.slice(0, MAX_STRING_LEN) + "…";
  return out;
}

function sanitizeName(name: string, opts: SanitizeOptions): string {
  let out = visibleText(name);
  if (opts.maskCredentials !== false) out = out.replace(KNOWN_TOKEN, MASK);
  return out.length > MAX_NAME_LEN ? out.slice(0, MAX_NAME_LEN) + "…" : out;
}

/** A command as a list of words: the word after `--password` is the secret itself. */
function hidesNextWord(word: unknown): boolean {
  return typeof word === "string" && /^--[A-Za-z0-9-]{1,64}$/.test(word) && isSecretName(word) && !/-(?:stdin|file)$/i.test(word);
}

export function sanitizeToolResult(input: unknown, opts: SanitizeOptions = {}, depth = 0): unknown {
  if (depth > MAX_DEPTH) return null;
  if (input === null || input === undefined) return input;
  if (typeof input === "string") return sanitizeString(input, opts);
  // A Date has no own enumerable keys: walked as an object it became `{}` and every timestamp of a tool result was lost.
  if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input.toISOString();
  // JSON.stringify throws on a bigint (a byte count from Prisma): the whole tool call would fail.
  if (typeof input === "bigint") return input.toString();
  if (Array.isArray(input)) {
    const hide = opts.maskCredentials !== false;
    return input.map((v, i) => (hide && typeof v === "string" && v && !v.startsWith("-") && hidesNextWord(input[i - 1]) ? MASK : sanitizeToolResult(v, opts, depth + 1)));
  }
  if (typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      const name = sanitizeName(k, opts);
      if (name === "__proto__") continue; // assigning it would change the object instead of adding a field
      const heldByName = opts.maskCredentials !== false && typeof v === "string" && v !== "" && name !== CONFIRM_FIELD && SECRET_FIELD_END.test(name);
      if (SECRET_FIELD_NAMES.has(name) || heldByName) {
        out[name] = null; // drop the secret value, keep the key so the shape is still legible
        continue;
      }
      out[name] = name === CONFIRM_HINT_FIELD && typeof v === "string" ? visibleText(v).slice(0, MAX_STRING_LEN) : sanitizeToolResult(v, opts, depth + 1);
    }
    return out;
  }
  return input; // number / boolean passthrough
}

/** The list with the longest text anywhere in `value`, and where it hangs. */
function longestList(value: unknown, at: { holder: Record<string, unknown> | unknown[]; key: string | number; path: string } | null, depth = 0): { holder: Record<string, unknown> | unknown[]; key: string | number; path: string; size: number } | null {
  if (value === null || typeof value !== "object" || depth > MAX_DEPTH + 1) return null;
  let best: ReturnType<typeof longestList> = null;
  if (Array.isArray(value) && value.length > 1 && at) best = { ...at, size: JSON.stringify(value).length };
  const entries: [string | number, unknown][] = Array.isArray(value) ? value.map((v, i) => [i, v]) : Object.entries(value);
  for (const [key, v] of entries) {
    const inner = longestList(v, { holder: value as Record<string, unknown> | unknown[], key, path: typeof key === "number" ? (at?.path ?? "") : at?.path ? `${at.path}.${key}` : key }, depth + 1);
    // a list inside a long list is not the one to cut first, unless it makes up most of it
    if (inner && (!best || inner.size > best.size / 2)) best = inner;
  }
  return best;
}

/**
 * The text of a sanitized result, at most `max` characters of valid JSON. What is too long loses the half of its longest list, again until it
 * fits: a list of log lines keeps its newest ones (the end), any other its first. `left` names the lists that were cut, for the answer to say so.
 */
export function fitToolResult(sanitized: unknown, max: number = MAX_RESULT_LEN): { text: string; left: string[] } {
  let text = JSON.stringify(sanitized) ?? "null";
  if (text.length <= max) return { text, left: [] };
  const root = { result: JSON.parse(text) as unknown };
  const left = new Set<string>();
  for (let n = 0; n < 64 && text.length > max; n++) {
    const list = longestList(root, null);
    if (!list) break;
    const items = (list.holder as Record<string | number, unknown[]>)[list.key]!;
    const keep = Math.floor(items.length / 2);
    const name = list.path.split(".").pop()!;
    (list.holder as Record<string | number, unknown>)[list.key] = name === "lines" ? items.slice(items.length - keep) : items.slice(0, keep);
    left.add(list.path.replace(/^result\.?/, "") || "result");
    text = JSON.stringify(root.result);
  }
  return text.length <= max ? { text, left: [...left] } : { text: "null", left: ["result"] };
}
