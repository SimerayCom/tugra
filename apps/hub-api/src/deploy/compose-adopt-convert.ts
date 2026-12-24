/**
 * Turning a compose project ADOPTED IN PLACE into a compose app Tugra holds itself (its own stored file, editable env, domains, networks and
 * mounts), without recreating its volumes. This module is the read-only first step: what the project's files resolve to, and what a
 * conversion would keep or could not carry.
 *
 * The project's files are resolved by `docker compose config --no-interpolate` in a helper container of the agent's own image, the same way the
 * adopted project is run (compose-adopt.ts), but sealed tighter: no network, no docker socket, the project directories read-only, every
 * capability dropped but DAC_READ_SEARCH. `${VAR}` is never substituted, so no value of the project's `.env` is read into the result; literal
 * values that the files themselves hold (an `environment:` entry written out, an `env_file` that compose inlines) are redacted on the hub
 * before anything is returned, and nothing is stored.
 */

import { composeMembersCmd } from "../common/compose-members";
import { stringify } from "yaml";
import { parseComposeYaml } from "./compose-yaml";
import { evaluateComposePolicy } from "./compose-safety";
import { ADOPT_IMAGE_PRELUDE, adoptMountDirs, type ComposeAdopt } from "./compose-adopt";
import { envFileProblem } from "./compose-adopt-env";
import { renderedPayloadSteps } from "./compose-render";
import { PREVIEW_ERR_MARKER } from "./compose-preview";

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** The resolved compose of an adopted project, as the agent prints it (renderedPayloadSteps markers). */
export function buildAdoptConfigScript(a: Pick<ComposeAdopt, "project" | "workingDir" | "files">): string {
  const mounts = adoptMountDirs(a)
    .map((d) => `-v ${shq(`${d}:${d}:ro`)}`)
    .join(" ");
  const files = a.files.map((f) => `-f ${shq(f.path)}`).join(" ");
  // the project's own dotenv is named explicitly (as the adopted project runs), but with --no-interpolate none of its values is used
  const inner = 'wd=$1; shift; f="$wd/.env"; [ -f "$f" ] || f=/dev/null; exec docker compose --env-file "$f" --project-directory "$wd" "$@"';
  const fail = `{ echo "${PREVIEW_ERR_MARKER}$(head -c 2000 "$E" | base64 | tr -d '\\n')"; rm -f "$E"; exit 1; }`;
  return [
    ...ADOPT_IMAGE_PRELUDE,
    'E=$(mktemp)',
    `TUGRA_R=$(timeout -k 5 60 docker run --rm --pull never --network none --label tugra.role=compose-helper --cap-drop ALL --cap-add DAC_READ_SEARCH \\`,
    `  --security-opt no-new-privileges --security-opt label=disable --pids-limit 64 --memory 256m ${mounts} -w ${shq(a.workingDir)} \\`,
    `  --entrypoint sh "$IMG" -c ${shq(inner)} sh ${shq(a.workingDir)} -p ${shq(a.project)} ${files} config --no-interpolate 2>"$E") || ${fail}`,
    'rm -f "$E"',
    ...renderedPayloadSteps("TUGRA_R", (message) => `{ echo "${message}"; exit 1; }`),
  ].join("\n");
}

/** Why a project cannot be converted as it is (each blocks the conversion until it is changed on the host or in Tugra). */
export const CONVERT_BLOCKERS = ["build_context", "no_services", "env_file_outside"] as const;
export type ConvertBlocker = (typeof CONVERT_BLOCKERS)[number];

export interface AdoptConversionPlan {
  services: string[];
  /** Named volumes and the docker volume each one is (kept as it is: the converted app names the same volume). */
  volumes: Array<{ key: string; name: string; external: boolean }>;
  networks: Array<{ key: string; name: string; external: boolean }>;
  /** Host directories and files the services mount: kept as they are, they stay outside Tugra's backups. */
  binds: Array<{ service: string; source: string; target: string }>;
  /** Variable names the files refer to (`${VAR}`): the values come from the project's `.env` on the host and are carried at conversion. */
  variables: string[];
  /** Host env files the services load (`env_file`, kept by reference): their values are carried into the app's environment at conversion. */
  envFiles: Array<{ service: string; path: string }>;
  blockers: Array<{ code: ConvertBlocker; service?: string }>;
  /** What Tugra's compose policy says about the file the conversion would store (the same checks every stored compose passes at deploy). */
  policy: Array<{ rule: string; severity: string; message: string }>;
}

/**
 * The compose file a conversion would store, and the volume names it keeps. The converted app runs under Tugra's own project name
 * (`tugra_<id>`), so every local volume names the docker volume it always used explicitly (`<old project>_<key>`, or the name the
 * project gave it): the data stays where it is, and those names are recorded on the app as the only explicit names the compose
 * policy accepts for it (keptVolumeNames). Networks hold no data: their names are dropped, and Tugra's project makes its own.
 * An env_file's values are carried into the app's environment at conversion, so the stored file no longer points at the host file.
 */
export function convertedCompose(resolvedYaml: string, project: string): { file: string; keptVolumes: string[] } {
  const doc = obj(parseComposeYaml(resolvedYaml)) ?? {};
  delete doc.name;
  for (const raw of Object.values(obj(doc.services) ?? {})) delete (obj(raw) ?? {}).env_file;
  const keptVolumes: string[] = [];
  for (const [key, raw] of Object.entries(obj(doc.volumes) ?? {})) {
    const entry = obj(raw) ?? {};
    const external = entry.external === true || !!obj(entry.external);
    if (external) continue; // judged by the policy as it is
    const name = typeof entry.name === "string" ? entry.name : `${project}_${key}`;
    (doc.volumes as Record<string, unknown>)[key] = { ...entry, name };
    keptVolumes.push(name);
  }
  for (const [key, raw] of Object.entries(obj(doc.networks) ?? {})) {
    const entry = obj(raw);
    if (!entry || entry.external === true || obj(entry.external)) continue;
    if (entry.name === `${project}_${key}`) delete entry.name;
    if (key === "default" && Object.keys(entry).length === 0) delete (doc.networks as Record<string, unknown>)[key];
  }
  if (obj(doc.networks) && Object.keys(doc.networks as object).length === 0) delete doc.networks;
  return { file: stringify(doc, { aliasDuplicateObjects: false }), keptVolumes: [...new Set(keptVolumes)].sort() };
}

const VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:[:?-][^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

function collectVars(node: unknown, out: Set<string>): void {
  if (typeof node === "string") {
    // `$$` is a literal dollar under --no-interpolate (`pa$$w0rd` is a value, not a variable): dropped first, so no fragment of a literal
    // value is ever read as a variable name (and returned as one)
    for (const m of node.replaceAll("$$", "").matchAll(VAR_RE)) out.add(m[1] ?? m[2]);
  } else if (Array.isArray(node)) {
    for (const x of node) collectVars(x, out);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      collectVars(k, out);
      collectVars(v, out);
    }
  }
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * What a resolved (`config --no-interpolate`) compose of an adopted project holds, read for a conversion. Volume and network names are the
 * ones compose resolved (`<project>_<key>` unless the file names them), so the converted app is pointed at the very same docker objects.
 */
/** `allowProxyLabels`: the instance owner's grant for this app, so the plan judges its `traefik.*` labels as the deploy will. */
export function planAdoptConversion(resolvedYaml: string, project: string, adopt?: Pick<ComposeAdopt, "workingDir" | "files">, opts: { allowProxyLabels?: boolean } = {}): AdoptConversionPlan {
  const doc = obj(parseComposeYaml(resolvedYaml)) ?? {};
  const services = obj(doc.services) ?? {};
  const plan: AdoptConversionPlan = { services: Object.keys(services).sort(), volumes: [], networks: [], binds: [], variables: [], envFiles: [], blockers: [], policy: [] };
  for (const [key, raw] of Object.entries(obj(doc.volumes) ?? {})) {
    const v = obj(raw) ?? {};
    const external = v.external === true || !!obj(v.external);
    plan.volumes.push({ key, name: typeof v.name === "string" ? v.name : external ? key : `${project}_${key}`, external });
  }
  for (const [key, raw] of Object.entries(obj(doc.networks) ?? {})) {
    const n = obj(raw) ?? {};
    const external = n.external === true || !!obj(n.external);
    plan.networks.push({ key, name: typeof n.name === "string" ? n.name : external ? key : `${project}_${key}`, external });
  }
  for (const [name, raw] of Object.entries(services)) {
    const s = obj(raw) ?? {};
    // a service built from a directory on the host: Tugra's stored compose has no build context to give it
    if (s.build !== undefined) plan.blockers.push({ code: "build_context", service: name });
    // `config --no-interpolate` keeps an env_file by reference (its values are not read here)
    for (const f of Array.isArray(s.env_file) ? s.env_file : s.env_file !== undefined ? [s.env_file] : []) {
      const path = typeof f === "string" ? f : typeof obj(f)?.path === "string" ? (obj(f)?.path as string) : null;
      if (path) plan.envFiles.push({ service: name, path });
      // the conversion reads its values in the sealed helper, which sees only the project's own directories
      if (path && adopt && envFileProblem(adopt, path) !== null) plan.blockers.push({ code: "env_file_outside", service: name });
    }
    for (const m of Array.isArray(s.volumes) ? s.volumes : []) {
      const vol = obj(m);
      if (vol && vol.type === "bind" && typeof vol.source === "string" && typeof vol.target === "string") plan.binds.push({ service: name, source: vol.source, target: vol.target });
    }
  }
  if (plan.services.length === 0) plan.blockers.push({ code: "no_services" });
  const vars = new Set<string>();
  collectVars(doc, vars);
  plan.variables = [...vars].sort();
  plan.binds.sort((a, b) => a.service.localeCompare(b.service) || a.target.localeCompare(b.target));
  const converted = convertedCompose(resolvedYaml, project);
  plan.policy = evaluateComposePolicy(converted.file, { keptVolumeNames: converted.keptVolumes, allowProxyLabels: opts.allowProxyLabels === true }).map((v) => ({ rule: v.rule, severity: v.severity, message: v.message }));
  return plan;
}

/**
 * Stop and remove every container of a compose project (by its Compose label) and say so only when none is left: exit 0 = none, anything
 * else = not known. Used before an adopted project is started again from its own files, on the volumes Tugra's copy ran on. Removed, not
 * only stopped: Docker starts a stopped `restart: always` container again when its daemon restarts, and two copies would then write the
 * same data. Volumes, networks and the app's directory are left alone, and a project that has no container is already done.
 */
export function buildProjectTeardownScript(project: string): string {
  const list = composeMembersCmd(project, { all: true, strict: true });
  return [
    "set -u",
    `TUGRA_C=$(${list}) || exit 1`,
    'if [ -n "$TUGRA_C" ]; then docker stop -t 30 $TUGRA_C >/dev/null; docker rm -f $TUGRA_C >/dev/null; fi',
    `TUGRA_C=$(${list}) || exit 1`,
    '[ -z "$TUGRA_C" ] || { echo "containers of the project are still there"; exit 1; }',
  ].join("\n");
}
