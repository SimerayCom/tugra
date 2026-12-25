/** Compose's own variable references (`$VAR`, `${VAR:-default}`, ...), resolved on the hub; the grammar is in compose-effective.ts. */
import { BadRequestException } from "@nestjs/common";

const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;

// DIAGNOSTICS NEVER CARRY VALUES. An interpolation error is stored in Deployment.logs and shown to the team, so it names the
// problem and where (never the text around it, never a resolved value, never a `${VAR:?message}` the tenant wrote).
function bad(msg: string): never {
  throw new BadRequestException(`compose variable interpolation failed: ${msg}`);
}

/** The variable values an interpolation substituted (so a policy message can be scrubbed of them). */
export type Used = Set<string>;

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
