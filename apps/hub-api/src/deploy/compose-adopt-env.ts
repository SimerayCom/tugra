/**
 * The values a converted stack carries (compose-adopt-convert.ts): the project's own `.env` (what its `${VAR}`s are interpolated from) and the
 * env files its services load (`env_file`). They are read on the server by a sealed helper (no network, no docker socket, the project's
 * directories read-only), come back base64-wrapped, and become the app's environment: Tugra keeps them encrypted and the stored compose
 * refers to them as `${KEY}`. Nothing here logs or returns a value; the caller writes them straight into the app's encrypted environment.
 */

import { posix } from "node:path";
import { stringify } from "yaml";
import { parseComposeYaml } from "./compose-yaml";
import { ADOPT_IMAGE_PRELUDE, adoptMountDirs, adoptPathProblem, type ComposeAdopt } from "./compose-adopt";
import { parseDotenv } from "../importer/sources/dokploy-map";

/** The largest file the read takes (a dotenv this size is already unusual). */
export const MAX_ENV_FILE_BYTES = 256 * 1024;
const MARK = "TUGRA_ADOPTENV";

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** Why an env file cannot be read for a conversion: outside the project's own directories (the helper sees nothing else), or not a plain path. */
export function envFileProblem(a: Pick<ComposeAdopt, "workingDir" | "files">, path: string): "outside" | "path" | null {
  if (adoptPathProblem(path) !== null) return "path";
  const dirs = adoptMountDirs(a);
  return dirs.some((d) => path === d || path.startsWith(`${d.replace(/\/+$/, "")}/`)) ? null : "outside";
}

/**
 * Reads the project's `.env` (index 0, absent is fine) and each env file (1..n) inside the sealed helper. Paths are validated by the caller
 * (envFileProblem) and passed as positional arguments; the inner script is a constant. Prints `TUGRA_ADOPTENV <i> ok <base64>`,
 * `TUGRA_ADOPTENV <i> missing` or `TUGRA_ADOPTENV <i> big`.
 */
export function buildAdoptEnvReadScript(a: Pick<ComposeAdopt, "workingDir" | "files">, envFiles: readonly string[]): string {
  const mounts = adoptMountDirs(a)
    .map((d) => `-v ${shq(`${d}:${d}:ro`)}`)
    .join(" ");
  const inner = [
    "i=0",
    'for f in "$@"; do',
    `  if [ ! -f "$f" ] || [ ! -r "$f" ]; then echo "${MARK} $i missing"`,
    `  elif [ "$(wc -c < "$f" | tr -d " ")" -gt ${MAX_ENV_FILE_BYTES} ]; then echo "${MARK} $i big"`,
    `  else printf '${MARK} %s ok ' "$i"; base64 -w0 "$f"; echo; fi`,
    "  i=$((i+1))",
    "done",
  ].join("\n");
  const paths = [posix.join(a.workingDir, ".env"), ...envFiles].map(shq).join(" ");
  return [
    ...ADOPT_IMAGE_PRELUDE,
    `timeout -k 5 30 docker run --rm --pull never --network none --label tugra.role=compose-helper --cap-drop ALL --cap-add DAC_READ_SEARCH \\`,
    `  --security-opt no-new-privileges --security-opt label=disable --pids-limit 32 --memory 64m ${mounts} \\`,
    `  --entrypoint sh "$IMG" -c ${shq(inner)} sh ${paths}`,
  ].join("\n");
}

export type EnvFileRead = { state: "ok"; content: string } | { state: "missing" } | { state: "big" } | { state: "unread" };

/** The read's output, index-aligned with [.env, ...envFiles]; an entry the output does not carry is `unread`. */
export function parseAdoptEnvRead(out: string, count: number): EnvFileRead[] {
  const res: EnvFileRead[] = Array.from({ length: count }, () => ({ state: "unread" }));
  for (const m of out.matchAll(new RegExp(`^${MARK} (\\d{1,2}) (ok|missing|big)(?: ([A-Za-z0-9+/=]*))?$`, "gm"))) {
    const i = Number(m[1]);
    if (i < 0 || i >= count) continue;
    res[i] = m[2] === "ok" ? { state: "ok", content: Buffer.from(m[3] ?? "", "base64").toString("utf8") } : { state: m[2] as "missing" | "big" };
  }
  return res;
}

export interface CarriedEnv {
  /** The app's environment after the conversion: the `.env` values, then every env file's. */
  env: Record<string, string>;
  /** Per service, the keys its env files gave it: the stored compose refers to each as `${KEY}`. */
  byService: Record<string, string[]>;
  /** Keys two sources give different values (one app environment cannot hold both): the conversion stops on them, by name. */
  conflicts: string[];
}

/** The project's values as one app environment (see CarriedEnv). */
export function carryEnv(dotenv: string | null, envFiles: ReadonlyArray<{ service: string; content: string }>): CarriedEnv {
  const env: Record<string, string> = {};
  const conflicts = new Set<string>();
  const put = (key: string, value: string): void => {
    if (key in env && env[key] !== value) conflicts.add(key);
    else env[key] = value;
  };
  for (const { key, value } of parseDotenv(dotenv)) put(key, value);
  const byService: Record<string, string[]> = {};
  for (const f of envFiles) {
    for (const { key, value } of parseDotenv(f.content)) {
      put(key, value);
      (byService[f.service] ??= []).push(key);
    }
  }
  for (const s of Object.keys(byService)) byService[s] = [...new Set(byService[s])].sort();
  return { env, byService, conflicts: [...conflicts].sort() };
}

/**
 * The stored compose of a conversion with each service's env-file keys referenced from the app's environment: `KEY: ${KEY}` added to its
 * `environment:` where the service does not set that key itself (compose lets `environment:` win over `env_file`, so a set key stays as it is).
 */
export function referenceCarriedEnv(file: string, byService: Readonly<Record<string, readonly string[]>>): string {
  const doc = (parseComposeYaml(file) ?? {}) as Record<string, unknown>;
  const services = (doc.services ?? {}) as Record<string, Record<string, unknown>>;
  for (const [name, keys] of Object.entries(byService)) {
    const svc = services[name];
    if (!svc || keys.length === 0) continue;
    const cur = svc.environment;
    const map: Record<string, unknown> = Array.isArray(cur)
      ? Object.fromEntries((cur as unknown[]).filter((x): x is string => typeof x === "string").map((x) => (x.includes("=") ? [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)] : [x, null])))
      : { ...((cur && typeof cur === "object" ? cur : {}) as Record<string, unknown>) };
    for (const k of keys) if (!(k in map)) map[k] = `\${${k}}`;
    svc.environment = map;
  }
  return stringify(doc, { aliasDuplicateObjects: false });
}
