/**
 * The EFFECTIVE compose model of a tenant (pasted / stored) compose: what Docker would actually run.
 *
 * A stored compose is written with `${VAR}` references, and Compose resolves them only at `up` time, on the agent. A policy
 * that inspects the raw file therefore judges text that is not what runs (`type: "${T:-bind}"`, `network_mode: ${M}`, a
 * `${HOST}` bind source...). So the HUB resolves the variables itself - it knows the app's resolved environment - applies
 * the FULL policy (keys and values) to the resolved model on every deploy, redeploy and rollback, and sends the agent that
 * exact model with every literal `$` escaped as `$$`, so Compose cannot interpolate it a second time.
 *
 * The grammar is Compose's own (compose-spec "Interpolation"): `$VAR`, `${VAR}`, `${VAR:-d}` / `${VAR-d}` (default),
 * `${VAR:?e}` / `${VAR?e}` (required), `${VAR:+r}` / `${VAR+r}` (replacement) and `$$` (a literal `$`); defaults and
 * replacements may nest. `:` variants treat an empty value like an unset one. Only string VALUES are interpolated (map keys
 * never are), exactly as Compose does.
 */

import { createHash } from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import { stringify } from "yaml";
import { parseComposeYaml } from "./compose-yaml";
import { assertSafeCompose, evaluateComposePolicy, type SafeComposeOpts } from "./compose-safety";
import { decideViolations, formatBlocking, type ComposePolicyStance, type Violation } from "./compose-policy-rules";

const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;

// DIAGNOSTICS NEVER CARRY VALUES. An interpolation error is stored in Deployment.logs and shown to the team, so it names the
// problem and where (never the text around it, never a resolved value, never a `${VAR:?message}` the tenant wrote).
function bad(msg: string): never {
  throw new BadRequestException(`compose variable interpolation failed: ${msg}`);
}

/** The variable values an interpolation substituted (so a policy message can be scrubbed of them). */
type Used = Set<string>;

/** Resolve every `$` reference in ONE scalar string against `env`. */
export function interpolateScalar(input: string, env: Readonly<Record<string, string>>, depth = 0, used?: Used): string {
  if (depth > 16) bad("nested too deeply");
  let out = "";
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    if (c !== "$") {
      out += c;
      i++;
      continue;
    }
    const n = input[i + 1];
    if (n === "$") {
      out += "$";
      i += 2;
      continue;
    }
    if (n !== undefined && NAME_START.test(n)) {
      let j = i + 2;
      while (j < input.length && NAME_CHAR.test(input[j])) j++;
      const v = env[input.slice(i + 1, j)];
      if (v) used?.add(v);
      out += v ?? "";
      i = j;
      continue;
    }
    if (n === "{") {
      // find the matching close brace, counting nested `${`
      let level = 1;
      let j = i + 2;
      while (j < input.length && level > 0) {
        if (input[j] === "$" && input[j + 1] === "{") {
          level++;
          j += 2;
          continue;
        }
        if (input[j] === "}") level--;
        j++;
      }
      if (level !== 0) bad("an unterminated ${ reference");
      const body = input.slice(i + 2, j - 1);
      out += resolveBraced(body, env, depth, used);
      i = j;
      continue;
    }
    // A `$` that starts no reference (`$(cat x)`, `$?`, `$2` in a healthcheck or a command) is kept as a literal dollar sign
    // (several catalog templates carry such shell text); it is escaped to `$$` on the way out like every other `$`.
    out += "$";
    i++;
    continue;
  }
  return out;
}

function resolveBraced(body: string, env: Readonly<Record<string, string>>, depth: number, used?: Used): string {
  if (body === "" || !NAME_START.test(body[0])) bad("an invalid ${...} reference");
  let j = 1;
  while (j < body.length && NAME_CHAR.test(body[j])) j++;
  const name = body.slice(0, j);
  const rest = body.slice(j);
  const v = env[name];
  const set = v !== undefined;
  if (rest === "") {
    if (v) used?.add(v);
    return v ?? "";
  }
  const m = /^(:?)([-?+])([\s\S]*)$/.exec(rest);
  if (!m) bad(`an invalid reference to ${name}`);
  const colon = m![1] === ":";
  const op = m![2];
  const word = m![3];
  const missing = colon ? !set || v === "" : !set;
  if (op === "-") {
    if (missing) return interpolateScalar(word, env, depth + 1, used);
    used?.add(v as string);
    return v as string;
  }
  if (op === "+") return missing ? "" : interpolateScalar(word, env, depth + 1, used);
  // `?`: required. The tenant's own message text is NOT repeated (it can interpolate, and it is stored in the deployment log).
  if (missing) bad(`required variable ${name} is not set`);
  if (v) used?.add(v);
  return v as string;
}

function mapStrings(node: unknown, f: (s: string) => string): unknown {
  if (typeof node === "string") return f(node);
  if (Array.isArray(node)) return node.map((x) => mapStrings(x, f));
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = mapStrings(v, f);
    return out;
  }
  return node;
}

/** The interpolated model (a plain tree, aliases expanded, merge keys resolved). */
export function effectiveComposeModel(composeYaml: string, env: Readonly<Record<string, string>>, used?: Used): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = parseComposeYaml(composeYaml);
  } catch {
    throw new BadRequestException("compose file is not valid YAML");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new BadRequestException("compose file must be a compose mapping");
  return mapStrings(doc, (s) => interpolateScalar(s, env, 0, used)) as Record<string, unknown>;
}

const dump = (m: unknown): string => stringify(m, { aliasDuplicateObjects: false, lineWidth: 0 });

/** Replace every substituted variable value (4+ characters) in `message` by a placeholder. */
export function scrubValues(message: string, used: Iterable<string>): string {
  let out = message;
  for (const v of [...used].filter((x) => x.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(v).join("<resolved value>");
  return out;
}

/**
 * Resolve, VALIDATE and return the YAML the agent is to run. Throws BadRequestException naming the offending directive and the
 * reason; any variable VALUE that ended up in a policy message is replaced by a placeholder (the message is stored in the
 * deployment log). The returned text has no interpolation left in it: every literal `$` is `$$`.
 */
export function buildEffectiveCompose(
  composeYaml: string,
  env: Readonly<Record<string, string>>,
  policy: SafeComposeOpts,
  stance?: ComposePolicyStance,
): string {
  const used: Used = new Set();
  const model = effectiveComposeModel(composeYaml, env, used);
  if (stance) {
    // The per-app decision: ALL violations, classified, decided by the app's stance (new app / exception / grace).
    const decision = decideViolations(evaluateComposePolicy(dump(model), policy), stance);
    if (decision.blocking.length > 0) {
      const scrubbed = decision.blocking.map((v) => ({ ...v, message: scrubValues(v.message, used) }));
      throw new BadRequestException(scrubValues(formatBlocking(scrubbed, stance), used));
    }
  } else {
    try {
      assertSafeCompose(dump(model), policy);
    } catch (e) {
      if (e instanceof BadRequestException) throw new BadRequestException(scrubValues(e.message, used));
      throw e;
    }
  }
  return dump(mapStrings(model, (s) => s.replaceAll("$", () => "$$")));
}

/**
 * Every violation of a stored compose, classified, WITHOUT running it: what the impact analysis and the preflight show. A
 * variable the app does not define resolves to empty; an interpolation that cannot resolve is itself a (warning) violation. No
 * message carries a resolved value.
 */
export function evaluateEffectiveCompose(composeYaml: string, env: Readonly<Record<string, string>>, policy: SafeComposeOpts): Violation[] {
  const used: Used = new Set();
  let model: Record<string, unknown>;
  try {
    model = effectiveComposeModel(composeYaml, env, used);
  } catch (e) {
    if (e instanceof BadRequestException) {
      return [{ rule: "interpolation", severity: "warning", field: "values", message: scrubValues(e.message, used), fix: "Fix the variable reference, or define the variable in the app's environment." }];
    }
    throw e;
  }
  return evaluateComposePolicy(dump(model), policy).map((v) => ({ ...v, message: scrubValues(v.message, used) }));
}

/** sha256 of a compose file's exact text: the identity a hub-generated template compose is trusted by. */
export function composeContentHash(composeFile: string): string {
  return createHash("sha256").update(composeFile, "utf8").digest("hex");
}

/**
 * Is this stored compose one the HUB itself produced from a catalog template (installTemplate, or the hub's own domain
 * rewrite of it)? Only then may it keep the template exceptions (a docker.sock bind, `privileged`...). The proof is the
 * template slug AND the content hash of the exact stored text being in the list the hub recorded when it generated it; a
 * pasted file - whatever `templateSlug` the client sent - is never in that list, and an edited template is not either.
 */
export function isTrustedTemplateCompose(app: { templateSlug?: string | null; composeFile?: string | null; templateComposeHashes?: readonly string[] | null }): boolean {
  if (!app.templateSlug || !app.composeFile) return false;
  return (app.templateComposeHashes ?? []).includes(composeContentHash(app.composeFile));
}
