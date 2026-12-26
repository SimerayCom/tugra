/**
 * Sanitize an MCP tool result before it is handed to a third-party AI client (Claude Desktop, ChatGPT,
 * an IDE …) as conversation context, with a Tugra-specific secret field-name set. This is defense-in-depth:
 * the tool catalog is curated to never return decrypted secret values in the first place (env is key-names
 * only, no presigned-URL tools), but the MCP layer bypasses the per-controller RedactSecretsInterceptor, so
 * we redact here too.
 *
 * - Named secret fields are nulled (never leak a secret value / credential-bearing URL into LLM context).
 * - Strings have code fences neutralized (a tool result must not be able to open an instruction block —
 *   prompt-injection defense) and are truncated.
 * - Unless the caller may read secrets, URL credentials and bearer tokens inside any string are masked, whatever the field is called.
 * - A depth guard prevents a pathological/circular structure from blowing the stack.
 */

import { maskLogText, plainLogText } from "../applications/log-mask";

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

const MAX_STRING_LEN = 2000;
const MAX_DEPTH = 8;

export interface SanitizeOptions {
  /** Mask credentials found inside string values. Off only for a caller whose scopes let it read secrets (the raw log tools). */
  maskCredentials?: boolean;
}

function sanitizeString(s: string, opts: SanitizeOptions): string {
  // Turn ``` into ''' so a tool result can't open a markdown/instruction fence in the model's context.
  let out = s.split("```").join("'''");
  if (opts.maskCredentials !== false) {
    const masked = maskLogText(out, []); // before the cut, so a half-cut URL is not missed
    if (masked !== plainLogText(out)) out = masked; // nothing to hide: a script or a command keeps its colour codes
  }
  if (out.length > MAX_STRING_LEN) out = out.slice(0, MAX_STRING_LEN) + "…";
  return out;
}

export function sanitizeToolResult(input: unknown, opts: SanitizeOptions = {}, depth = 0): unknown {
  if (depth > MAX_DEPTH) return null;
  if (input === null || input === undefined) return input;
  if (typeof input === "string") return sanitizeString(input, opts);
  // A Date has no own enumerable keys: walked as an object it became `{}` and every timestamp of a tool result was lost.
  if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input.toISOString();
  // JSON.stringify throws on a bigint (a byte count from Prisma): the whole tool call would fail.
  if (typeof input === "bigint") return input.toString();
  if (Array.isArray(input)) return input.map((i) => sanitizeToolResult(i, opts, depth + 1));
  if (typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (SECRET_FIELD_NAMES.has(k)) {
        out[k] = null; // drop the secret value, keep the key so the shape is still legible
        continue;
      }
      out[k] = sanitizeToolResult(v, opts, depth + 1);
    }
    return out;
  }
  return input; // number / boolean passthrough
}
