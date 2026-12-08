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
  "imageUpstreamDigest",
  "imageUpstreamCheckedAt",
  "imageUpstreamChangedAt",
  "imageCheckError",
  "imageCheckFailures",
  "imageUpdateNotifiedDigest",
]);

/** What a deploy of the app consumes of the commit's identity: the deployed SHA as `SOURCE_COMMIT` (runtime or build), or in a pushed alias tag. */
export function consumesCommitIdentity(app: { source?: string | null; sourceCommitMode?: string | null; pushToRegistry?: boolean | null; pushImageTag?: string | null }): boolean {
  if (app.source === "GIT" && app.sourceCommitMode && app.sourceCommitMode !== "OFF") return true;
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
  });
  return { fingerprint: createHash("sha256").update(text).digest("hex"), commitBound: consumesCommitIdentity(app) };
}

/** A deployment row's liveness facts (the columns the choice below reads). */
export interface LiveCandidate {
  id: string;
  createdAt: Date;
  liveAt?: Date | null;
}

/**
 * The deployment that is serving: of the SUCCESS rows, the one that became live last. A deployment becomes live when it ends (`liveAt`);
 * a row from before that column existed (or one another module wrote) counts from its creation. NOT the newest by creation: a deploy that
 * waited in the queue while a rollback ran ahead of it ends later than the rollback, and is the one serving.
 */
export function liveDeploymentOf<T extends LiveCandidate>(successRows: readonly T[]): T | null {
  let best: T | null = null;
  let bestAt = -Infinity;
  for (const r of successRows) {
    const at = (r.liveAt ?? r.createdAt).getTime();
    if (best === null || at > bestAt || (at === bestAt && r.createdAt.getTime() > best.createdAt.getTime())) {
      best = r;
      bestAt = at;
    }
  }
  return best;
}
