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
import { parse, stringify } from "yaml";
import { assertSafeCompose, type SafeComposeOpts } from "./compose-safety";

const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;

function bad(msg: string): never {
  throw new BadRequestException(`compose variable interpolation failed: ${msg}`);
}

/** Resolve every `$` reference in ONE scalar string against `env`. */
export function interpolateScalar(input: string, env: Readonly<Record<string, string>>, depth = 0): string {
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
      out += env[input.slice(i + 1, j)] ?? "";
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
      if (level !== 0) bad(`unterminated \${ in "${input.slice(i, i + 40)}"`);
      const body = input.slice(i + 2, j - 1);
      out += resolveBraced(body, env, depth);
      i = j;
      continue;
    }
    bad(`invalid "$" in "${input.slice(Math.max(0, i - 10), i + 20)}" (write $$ for a literal dollar sign)`);
  }
  return out;
}

function resolveBraced(body: string, env: Readonly<Record<string, string>>, depth: number): string {
  if (body === "" || !NAME_START.test(body[0])) bad(`invalid reference \${${body.slice(0, 40)}}`);
  let j = 1;
  while (j < body.length && NAME_CHAR.test(body[j])) j++;
  const name = body.slice(0, j);
  const rest = body.slice(j);
  const v = env[name];
  const set = v !== undefined;
  if (rest === "") return v ?? "";
  const m = /^(:?)([-?+])([\s\S]*)$/.exec(rest);
  if (!m) bad(`invalid reference \${${body.slice(0, 40)}}`);
  const colon = m![1] === ":";
  const op = m![2];
  const word = m![3];
  const missing = colon ? !set || v === "" : !set;
  if (op === "-") return missing ? interpolateScalar(word, env, depth + 1) : (v as string);
  if (op === "+") return missing ? "" : interpolateScalar(word, env, depth + 1);
  // `?`: required
  if (missing) bad(`required variable ${name} is missing a value${word ? `: ${interpolateScalar(word, env, depth + 1)}` : ""}`);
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
export function effectiveComposeModel(composeYaml: string, env: Readonly<Record<string, string>>): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = parse(composeYaml, { merge: true });
  } catch {
    throw new BadRequestException("compose file is not valid YAML");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new BadRequestException("compose file must be a compose mapping");
  return mapStrings(doc, (s) => interpolateScalar(s, env)) as Record<string, unknown>;
}

const dump = (m: unknown): string => stringify(m, { aliasDuplicateObjects: false, lineWidth: 0 });

/**
 * Resolve, VALIDATE and return the YAML the agent is to run. Throws BadRequestException naming the offending directive.
 * The returned text has no interpolation left in it: every literal `$` is `$$`.
 */
export function buildEffectiveCompose(composeYaml: string, env: Readonly<Record<string, string>>, policy: SafeComposeOpts): string {
  const model = effectiveComposeModel(composeYaml, env);
  assertSafeCompose(dump(model), policy);
  return dump(mapStrings(model, (s) => s.replaceAll("$", () => "$$")));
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
