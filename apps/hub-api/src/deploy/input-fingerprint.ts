import { createHash } from "node:crypto";

/**
 * A fingerprint of everything a deploy of an app is built and run from, other than the git tree: the app's own settings (every column of its
 * row except the ones that change by themselves), the environment as it resolves for the build and the run (app, shared, linked, secret
 * variables), the build args, the build secrets and the compose per-service domains. Two deploys with the same git tree and the same
 * fingerprint produce the same result; a push may be skipped only then.
 *
 * It is a SHA-256 of a canonical text of those inputs, so no value of theirs can be read back from it. It is deliberately a blacklist: a column
 * that is not listed in {@link VOLATILE_APP_COLUMNS} counts. A column that turns out to change by itself costs a skipped skip (the push
 * deploys); a column wrongly left out would skip a deploy that was needed, so the list errs on the side of fewer exclusions.
 */

/** App columns that move without anyone changing the app's configuration: runtime state and the image-update probe's bookkeeping. */
export const VOLATILE_APP_COLUMNS: ReadonlySet<string> = new Set([
  "status",
  // the serving pointer moves with every deploy, the opt-in setting is not a deploy input, and these are cosmetic
  "servingDeploymentId",
  "skipUnchangedPush",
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
]);

/**
 * Whether a Dockerfile's COPY or ADD takes the whole build context (`.`, `./`, `*`) or `.git` itself from the checkout, which brings the git
 * directory (its HEAD, its commit ids) into the image. Only a Dockerfile the hub holds can be read (an inline one); a repository's own
 * Dockerfile cannot, which is why the setting's help text warns about it. `COPY --from=` (another stage) is not the checkout.
 */
export function dockerfileCopiesGit(text: string | null | undefined): boolean {
  if (!text) return false;
  const whole = new Set([".", "./", "*", "./*", ".git", ".git/", "./.git", "./.git/", ".git/*"]);
  for (const raw of text.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const m = /^\s*(?:COPY|ADD)\s+(.*)$/i.exec(raw);
    if (!m) continue;
    const tokens = m[1].trim().split(/\s+/);
    if (tokens.some((t) => /^--from=/i.test(t))) continue;
    const args = tokens.filter((t) => !t.startsWith("--"));
    if (args.length < 2) continue;
    const sources = args.slice(0, -1).map((t) => t.replace(/^["'\[]|["',\]]$/g, ""));
    if (sources.some((t) => whole.has(t))) return true;
  }
  return false;
}

/**
 * What a deploy of the app consumes of the commit's identity (so the git tree alone does not say what it builds or runs): the deployed SHA as
 * `SOURCE_COMMIT` (runtime or build), a `{sha}` alias tag, or an inline Dockerfile that copies the checkout's `.git`. Such an app is never skipped.
 */
export function consumesCommitIdentity(app: { source?: string | null; sourceCommitMode?: string | null; pushToRegistry?: boolean | null; pushImageTag?: string | null; inlineDockerfile?: string | null }): boolean {
  if (app.source === "GIT" && app.sourceCommitMode && app.sourceCommitMode !== "OFF") return true;
  if (dockerfileCopiesGit(app.inlineDockerfile)) return true;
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

/** The resolved inputs of a deploy that are not columns of the app row. */
export interface ResolvedDeployInputs {
  /** The environment as it resolves for the run (shared, linked, secret and app variables, flags applied). */
  env: Record<string, string>;
  /** The variables that ride the build, and the build secrets (a DOCKERFILE build mounts them). */
  buildArgs?: Record<string, string> | null;
  buildSecrets?: Record<string, string> | null;
  /** Per-variable flags. */
  envMeta?: unknown;
  /** A compose app's per-service domains. */
  serviceDomains?: readonly unknown[] | null;
  /**
   * What the app's settings resolve to behind their ids, read by the SAME resolvers a deploy uses: the registry destination (URL, prefix,
   * username) and a revision of its credential (a hash of the stored blob, never the secret), the effective certificate resolver and DNS-01
   * settings, and the settings of the servers it builds and runs on that change the build or the runtime.
   */
  effective?: unknown;
}

export interface DeployInputs {
  fingerprint: string;
  /** The deploy consumes the commit's identity: a push may be skipped only when it is the very commit the running deployment built. */
  commitBound: boolean;
}

/** The fingerprint of an app's deploy inputs (see the file comment). `app` is the app row as stored. */
export function deployInputFingerprint(app: Record<string, unknown>, inputs: ResolvedDeployInputs): DeployInputs {
  const row: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(app)) if (!VOLATILE_APP_COLUMNS.has(k)) row[k] = v;
  const text = canon({
    v: 1,
    app: row,
    env: inputs.env ?? {},
    envMeta: inputs.envMeta ?? null,
    buildArgs: inputs.buildArgs ?? null,
    buildSecrets: inputs.buildSecrets ?? null,
    serviceDomains: inputs.serviceDomains ?? null,
    effective: inputs.effective ?? null,
  });
  return { fingerprint: createHash("sha256").update(text).digest("hex"), commitBound: consumesCommitIdentity(app) };
}
