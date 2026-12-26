/**
 * Pure helper for "inject env as build args" (Dockerfile builds): turns the app's runtime env into the
 * `--build-arg` set. Imported by deploy-script.ts (script emission) and the service (pre-flight), so an
 * oversize environment fails early, before any container swap.
 */
import { BUILD_KEY_RE } from "../common/env-key";
import { sendsHere } from "../observe/observe-env";
import { BUILD_SECRETS_MAX_TOTAL_BYTES } from "../applications/dto"; // 48 KiB; the script travels as one bash -c argument

export const BUILD_ARG_KEY = BUILD_KEY_RE;

/**
 * Runtime variables that are never injected as build args. `NODE_ENV=production` reaching every stage makes the install step skip
 * devDependencies (a Next/Nuxt build then fails on a missing bundler plugin, DeclareAll 3 Dec 2026); a Dockerfile sets it itself where it wants it.
 * An explicit build arg (or a variable flagged build-time) still passes it on purpose.
 */
export const NEVER_INJECTED = new Set(["NODE_ENV"]);

export function looksSensitiveKey(key: string): boolean {
  return /(^|[_-])(secret|token|passw(or)?d|private[_-]?key|api[_-]?key|access[_-]?key|credential|auth[_-]?(key|token|secret))s?($|[_-])/i.test(key);
}

export function injectableBuildArgs(app: { env?: Record<string, string>; buildArgs?: Record<string, string>; buildSecrets?: Record<string, string>; buildFlagKeys?: string[] }): {
  args: Record<string, string>;
  keys: string[];
  sensitive: string[];
  skipped: number;
  /** The app marks its build-time variables: only those (and explicit build args) are passed, the rest of the runtime env is not. */
  flaggedOnly: boolean;
} {
  const secretKeys = new Set(Object.keys(app.buildSecrets ?? {})); // a secret must never become a build arg
  // An app whose variables say which are build-time (Coolify's "build variable" flags carry over on import) already passes exactly those:
  // injecting the whole runtime env on top bakes every other value into the image and can break the build (DeclareAll CRM, 3 Dec 2026).
  const flaggedOnly = (app.buildFlagKeys?.length ?? 0) > 0;
  const out: Record<string, string> = {};
  let skipped = 0;
  const telemetry = sendsHere(app.env ?? {}); // the token of the running app, which the build does not need: it would stay in the image's history
  for (const [k, v] of Object.entries(app.env ?? {})) {
    if (flaggedOnly || !BUILD_ARG_KEY.test(k) || secretKeys.has(k) || NEVER_INJECTED.has(k) || (telemetry && k.startsWith("OTEL_EXPORTER_OTLP_"))) {
      skipped++;
      continue;
    }
    out[k] = v;
  }
  const args = { ...out, ...(app.buildArgs ?? {}) }; // explicit build args win
  const bytes = Object.entries(args).reduce((n, [k, v]) => n + Buffer.byteLength(`${k}=${v}`, "utf8"), 0);
  if (bytes > BUILD_SECRETS_MAX_TOTAL_BYTES) {
    throw new Error(`TUGRA: injectEnvAsBuildArgs would pass ${bytes} bytes of environment as build arguments (limit ${BUILD_SECRETS_MAX_TOTAL_BYTES}) - trim the environment or use build secrets`);
  }
  const keys = Object.keys(args);
  return { args, keys, sensitive: keys.filter(looksSensitiveKey), skipped, flaggedOnly };
}
