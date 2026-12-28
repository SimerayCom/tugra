import { createHash } from "node:crypto";

/**
 * The fingerprint of a deploy: a SHA-256 of the EXACT spec the hub dispatched (the object that built the deploy command: the app's settings
 * as stored, the resolved environment, build args and build secrets, the certificate and DNS-01 hydration, the registry destination and
 * credential, the compose per-service domains), with what differs per invocation normalised out: the marker nonce, the build-disk need, the
 * short-lived git token, the one-shot label-scrub flag, the move overrides and the deployment id inside tags. It is taken from the same object
 * that builds the command, so nothing is resolved twice; a later push renders the spec a deploy would dispatch NOW and hashes it the same way.
 * Equal hashes and an equal git tree mean the deploy would produce what already runs. No value can be read back from a SHA-256.
 *
 * The app row part is a blacklist: a column not in {@link VOLATILE_APP_COLUMNS} counts. A column that turns out to change by itself costs a
 * skipped skip (the push deploys); one wrongly left out would skip a deploy that was needed.
 */

/** App columns that move without anyone changing the app's configuration: runtime state and the image-update probe's bookkeeping. */
export const VOLATILE_APP_COLUMNS: ReadonlySet<string> = new Set([
  "status",
  // the serving pointer moves with every deploy, the opt-in setting is not a deploy input, and these are cosmetic
  "servingDeploymentId",
  "skipUnchangedPush",
  "deployAfterChecks",
  "deployGate",
  "gitReportSince",
  "gitReportProvider",
  "checkedCommit",
  "iconUpdatedAt",
  "iconKey",
  "description",
  "tags",
  "imageUpstreamDigest",
  "imageUpstreamCheckedAt",
  "imageUpstreamChangedAt",
  "imageCheckError",
  "imageCheckFailures",
  "imageUpdateNotifiedDigest",
  // what the serving container's Cloudflare lock was rendered with: written by the deploy that goes live, so it is never an input of one
  "originLockRanges",
  // how a deploy without an answer to the health check is judged: a deploy writes them, they change nothing it builds or runs
  "healthSilentAllowed",
  "healthSilentAt",
]);

/** Spec fields that differ per invocation without changing what a deploy builds or runs. */
const PER_INVOCATION_SPEC_FIELDS: ReadonlySet<string> = new Set(["markNonce", "buildDiskNeedBytes", "buildMemoryLimitMb", "gitToken", "customLabelsScrub", "prebuilt", "checked", "healthSilentAllowed"]);

/**
 * Whether the inline Dockerfile's COPY/ADD (or a bind-mounting RUN) can put the checkout's `.git` into the image or read it, or its use of
 * the build context cannot be told. Only a Dockerfile the hub holds can be read (an inline one); a repository's own Dockerfile cannot, which
 * is why the setting's help text warns about it. A source is known to be harmless only when it is a plain relative path that names one thing
 * (no glob, no variable, not `.`, not `.git`, not above the context); `COPY --from=` (another stage) is not the context. The JSON form
 * (`COPY ["a", "b"]`), heredoc forms and anything that does not parse count as reading the context: the answer errs towards "commit-bound".
 */
export function dockerfileUsesGitContext(text: string | null | undefined): boolean {
  if (!text) return false;
  const logical = text.replace(/\\[ \t]*\r?\n/g, " ").split(/\r?\n/);
  for (const raw of logical) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^RUN\b/i.test(line) && /--mount=[^\s]*type=bind/i.test(line) && !/--mount=[^\s]*from=/i.test(line)) return true; // binds the context
    const m = /^(COPY|ADD)\s+(.*)$/i.exec(line);
    if (!m) continue;
    let rest = m[2].trim();
    const flags: string[] = [];
    for (;;) {
      const f = /^(--[A-Za-z-]+(?:=\S*)?)\s+(.*)$/.exec(rest);
      if (!f) break;
      flags.push(f[1]);
      rest = f[2].trim();
    }
    if (flags.some((f) => /^--from=/i.test(f))) continue; // from another stage or image: not the context
    if (rest.startsWith("<<")) return true; // heredoc: the source is inline text, but the target form is unknown: treat as unknown
    let args: string[];
    if (rest.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(rest);
        if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) return true;
        args = parsed as string[];
      } catch {
        return true; // not valid JSON: unknown
      }
    } else {
      args = rest.split(/\s+/);
    }
    if (args.length < 2) return true;
    const sources = args.slice(0, -1).map((t) => t.replace(/^["']|["']$/g, ""));
    for (const raw2 of sources) {
      if (/^https?:\/\//i.test(raw2) || /^git@/i.test(raw2)) continue; // a remote source (ADD url): not the context
      const src = raw2.replace(/^(\.\/)+/, ""); // "./package.json" is "package.json"; "." and "./" become empty: the whole context
      if (!src || /[*?[\]${}`]/.test(src) || src === "." || src.startsWith("/") || src.split("/").some((seg) => seg === ".." || seg === ".git" || seg === ".")) return true;
    }
  }
  return false;
}

/**
 * What a deploy of the app consumes of the commit's identity (so the git tree alone does not say what it builds or runs): the deployed SHA as
 * `SOURCE_COMMIT` (runtime or build), a `{sha}` alias tag, or an inline Dockerfile whose use of the context can put `.git` in the image or is
 * not known. Such an app is never skipped.
 */
export function consumesCommitIdentity(app: { source?: string | null; sourceCommitMode?: string | null; pushToRegistry?: boolean | null; pushImageTag?: string | null; inlineDockerfile?: string | null }): boolean {
  if (app.source === "GIT" && app.sourceCommitMode && app.sourceCommitMode !== "OFF") return true;
  if (dockerfileUsesGitContext(app.inlineDockerfile)) return true;
  return !!app.pushToRegistry && typeof app.pushImageTag === "string" && app.pushImageTag.includes("{sha}");
}

/** Stable text of a value: object keys sorted, dates as ISO text, `undefined` left out (so a missing key and an undefined one agree). */
function canon(v: unknown): string {
  if (v === null) return "null";
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (typeof v === "bigint") return JSON.stringify(v.toString());
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canon(x))).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** The app row without the columns that move by themselves. */
export function stableAppRow(app: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(app)) if (!VOLATILE_APP_COLUMNS.has(k)) row[k] = v;
  return row;
}

export interface DispatchedSpecHash {
  fingerprint: string;
  /** The deploy consumes the commit's identity: a push is never skipped for such an app. */
  commitBound: boolean;
}

/**
 * The fingerprint of the spec a deploy dispatches. `spec` is the object that built the command (an AppSpec), `app` the stored row it was
 * built from, `depId` the deployment id its tags carry (normalised out, so a rendered spec for a push hashes like the dispatched one).
 */
export function dispatchedSpecHash(app: Record<string, unknown>, spec: object, depId: string, serviceDomains: readonly unknown[] = []): DispatchedSpecHash {
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec)) if (!PER_INVOCATION_SPEC_FIELDS.has(k)) rest[k] = v;
  // the deployment id inside tags, as a whole token (never a stray run of the same characters inside another value)
  const idRe = new RegExp(`(?<![A-Za-z0-9])${depId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "g");
  const row = stableAppRow(app);
  const text = canon({ v: 2, app: row, spec: rest, serviceDomains }).replace(idRe, "<dep>");
  // `.<columns>`: which app columns the hash covered. A hub release that adds a column changes every fingerprint (the column is a deploy
  // input); with the suffix a reader can tell "the app changed" from "the hub's schema changed since that deploy" (fingerprintColumnsMatch)
  return { fingerprint: `${createHash("sha256").update(text).digest("hex")}.${appColumnsTag(row)}`, commitBound: consumesCommitIdentity(app) };
}

/** A short tag of the set of app columns a fingerprint covers (names only, sorted). */
export function appColumnsTag(row: Record<string, unknown>): string {
  return createHash("sha256").update(Object.keys(row).sort().join(",")).digest("hex").slice(0, 8);
}

/**
 * Was `stored` (a deployment's recorded fingerprint) computed over the same app columns as `current`? False for a fingerprint recorded by
 * an older hub (no suffix, or another column set): comparing the two then says nothing about whether the app itself changed.
 */
export function fingerprintColumnsMatch(stored: string, current: string): boolean {
  const tag = (f: string): string | null => /^[0-9a-f]{64}\.([0-9a-f]{8})$/.exec(f)?.[1] ?? null;
  const a = tag(stored);
  return a !== null && a === tag(current);
}

/** A hash of arbitrary rows (the cheap input revision a skip decision re-reads under the lock). */
export function revisionHash(parts: unknown): string {
  return createHash("sha256").update(canon(parts)).digest("hex");
}
