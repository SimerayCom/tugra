import { BadRequestException } from "@nestjs/common";
import { SAFE_CAPS, isSensitivePath } from "./compose-safety";
import { tokenizeDockerOptions, type HostMount } from "./deploy-script";
import { LABEL_NAMESPACE_WHY, reservedLabelNamespace } from "./label-namespaces";
import { isPlainName, PLAIN_NAME_WHY, RESERVED_NAME_WHY, showName, tenantNameProblem } from "./reserved-names";
import { DockerOptionSyntaxError, dockerFlagNameUse, parseNetworkOpt } from "./docker-run-names";

/** Max host bind-mounts per app — a sane cap so one app can't attach an unbounded number of host dirs. */
export const MAX_HOST_MOUNTS = 20;

/**
 * Validate an app's structured host bind-mounts (the friendly "Host folders" UI) with the SAME safety bar
 * the free-form dockerOptions `-v` path already enforces: each source must be an absolute host path that is
 * NOT the docker socket and NOT a sensitive system path (isSensitivePath also rejects `..`, `${}` and
 * normalizes `/./`, `//`). A `:` is rejected in either path so docker's `-v host:ctr[:ro]` parse stays
 * unambiguous. Returns the cleaned list (trimmed, readOnly coerced to a real boolean); throws on any
 * violation so a bad mount fails with a clear 400 now, not a broken deploy later.
 */
export function validateHostMounts(mounts: unknown): HostMount[] {
  if (mounts == null) return [];
  if (!Array.isArray(mounts)) throw new BadRequestException("hostMounts must be a list");
  if (mounts.length > MAX_HOST_MOUNTS) throw new BadRequestException(`at most ${MAX_HOST_MOUNTS} host folders per app`);
  const okPath = (p: string) => typeof p === "string" && p.startsWith("/") && !p.includes(":") && !/[\s\n\r]/.test(p) && p.length <= 1024;
  return mounts.map((raw) => {
    const m = (raw ?? {}) as { hostPath?: unknown; containerPath?: unknown; readOnly?: unknown };
    const hostPath = typeof m.hostPath === "string" ? m.hostPath.trim() : "";
    const containerPath = typeof m.containerPath === "string" ? m.containerPath.trim() : "";
    if (!okPath(hostPath)) throw new BadRequestException(`host path must be an absolute path without ':' — got "${hostPath}"`);
    if (!okPath(containerPath)) throw new BadRequestException(`container path must be an absolute path without ':' — got "${containerPath}"`);
    if (isDockerSock(hostPath)) throw new BadRequestException("the docker socket cannot be mounted");
    if (isSensitivePath(hostPath)) throw new BadRequestException(`host path ${hostPath} is a protected system path`);
    return { hostPath, containerPath, readOnly: m.readOnly !== false }; // default read-only (safer for media)
  });
}

/**
 * Structural safety check for an app's free-form `dockerOptions` (advanced `docker run` flags on IMAGE/GIT
 * apps). Shell INJECTION is already neutralized by dockerOptionsArgs (tokenize + shell-quote per word) —
 * but a value that is a LEGITIMATE docker flag still runs verbatim, and flags like `--privileged`,
 * `-v /:/host`, a docker.sock bind, host namespaces, host devices or `--cap-add=ALL` let a team member
 * escape the container and take over the shared host. Compose overrides already get this class of check
 * (compose-safety.ts); this is the `docker run` equivalent, reusing the same allowlist/denylist so an
 * `apps:config` member cannot grant themselves host root. Throws BadRequestException on a disallowed flag
 * (or an unterminated quote — fail closed).
 */

// Flags that consume a value (either `--flag=value` or `--flag value`).
const VALUE_FLAGS = new Set([
  "-v", "--volume", "--volumes-from", "--mount", "--device", "--device-cgroup-rule", "--cap-add",
  "--network", "--net", "--pid", "--ipc", "--uts", "--userns", "--cgroupns",
  "--security-opt", "--cgroup-parent", "--label", "-l",
  // names the container answers to (see reserved-names.ts)
  "--hostname", "-h", "--network-alias", "--net-alias", "--link", "--add-host", "--domainname", "--dns-search",
]);

// docker-run short flags, split by whether they take a value (pflag semantics). Only `-v`/`-l` are gated,
// but we must parse the WHOLE short-flag cluster to know whether a `v`/`l` sits at a flag position (a real
// `-v`/`-l`) or inside another flag's attached value. A boolean short is consumed and parsing continues; a
// value short owns the rest of the token as its value and ends the cluster; an unknown short letter fails
// closed (we can't prove a later `-v`/`-l` isn't a live flag).
const BOOL_SHORTS = new Set(["d", "i", "t", "P"]);
const VALUE_SHORTS = new Set(["a", "c", "e", "h", "l", "m", "p", "u", "v", "w"]);

function dangerousNamespace(v: string): boolean {
  const s = v.trim().toLowerCase();
  return s === "host" || s.startsWith("container:");
}

function isDockerSock(source: string): boolean {
  return source === "/var/run/docker.sock" || source === "/run/docker.sock" || /(^|\/)docker\.sock$/.test(source);
}

function checkVolumeSource(source: string, what: string): void {
  if (!source) return;
  if (isDockerSock(source)) throw disallowed("docker socket bind");
  if (isSensitivePath(source)) throw disallowed(`${what} of sensitive host path ${source}`);
}

function reservedFlag(flag: string): BadRequestException {
  return disallowed(`${flag} names a reserved name (${RESERVED_NAME_WHY})`);
}

function notPlainFlag(flag: string, value: string): BadRequestException {
  return disallowed(`${flag} value "${showName(value)}" is not a plain name (${PLAIN_NAME_WHY})`);
}

/**
 * Characters no `docker run` option has a use for, refused anywhere in the text before it is read: control characters other than the
 * tab and line breaks that separate options (C0, DEL, C1 such as U+0085), the Unicode line and paragraph separators, and invisible
 * format characters (zero-width, joiners, bidirectional overrides, U+FEFF). They are what a parser difference is built from (Go trims
 * U+0085, JavaScript does not; a bidi override shows one flag and runs another), and they never appear in a real option.
 */
const INVISIBLE_OR_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/u;

/** A long flag name as Docker defines them: lowercase ASCII words and hyphens. Anything else is refused rather than guessed at. */
const LONG_FLAG_NAME = /^--[a-z0-9][a-z0-9-]*$/;

function disallowed(what: string): BadRequestException {
  return new BadRequestException(`dockerOptions contains a disallowed flag: ${what}`);
}

/** One parsed flag of a docker-run option string: its canonical name (`--label`, `-l`, `-v`, `--privileged`…) and
 *  its value ("" when absent). Walks the tokens with the exact pflag semantics assertSafeDockerOptions needs
 *  (short-flag clusters, attached values, `--flag value`), failing closed on an unrecognized short flag. */
function* walkFlags(tokens: string[]): Generator<{ name: string; val: string }> {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith("-")) continue; // a bare value / positional — not a flag we gate
    if (tok === "-") continue; // a lone dash is not a flag
    let name: string;
    let value: string | undefined;
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      name = eq === -1 ? tok : tok.slice(0, eq);
      value = eq === -1 ? undefined : tok.slice(eq + 1);
    } else {
      // Single-dash short flag (or cluster). pflag accepts an ATTACHED value (`-v/data`, `-ltraefik.x=y`)
      // and short-flag bundling (`-itv/data`), so a naive `slice(0,'=')` split lets a gated short flag
      // smuggle its value past the switch (e.g. `-v/:/host` had name `-v/:/host`, matching no case). Walk
      // the cluster per pflag rules; fail closed on anything we can't resolve.
      const body = tok.slice(1);
      name = tok; // default: no value-taking short found (all-boolean cluster) → matches no gated case
      value = undefined;
      for (let j = 0; j < body.length; j++) {
        const ch = body[j];
        if (BOOL_SHORTS.has(ch)) continue; // boolean flag, keep scanning the cluster
        if (VALUE_SHORTS.has(ch)) {
          name = `-${ch}`;
          let rest = body.slice(j + 1);
          if (rest.startsWith("=")) rest = rest.slice(1); // `-v=/foo` attached-with-equals
          value = rest === "" ? undefined : rest;
          break; // this value short owns the remainder; cluster ends
        }
        throw disallowed(`unrecognized short flag "-${ch}" in "${tok}" — use the explicit --flag form`);
      }
    }
    // `--flag value` form: pull the next token as the value (docker requires one; a following flag means
    // the value is absent, which docker would reject anyway).
    if (value === undefined && VALUE_FLAGS.has(name) && i + 1 < tokens.length && !tokens[i + 1].startsWith("-")) {
      value = tokens[++i];
    }
    yield { name, val: value ?? "" };
  }
}

function tokenizeOrThrow(raw: string): string[] {
  try {
    return tokenizeDockerOptions(raw);
  } catch {
    throw new BadRequestException("dockerOptions has an unterminated quote");
  }
}

/** Every `--label k=v` / `--label=k=v` / `-l k=v` / `-lk=v` an operator put in raw dockerOptions (split at the
 *  first `=`; a key with no `=` has an empty value). Throws like the safety gate on an unterminated quote or an
 *  unrecognized short flag. Used for the read-only "from Docker options" view and the label collision checks. */
export function dockerOptionLabels(raw: string | null | undefined): { key: string; value: string }[] {
  if (!raw || !raw.trim()) return [];
  const out: { key: string; value: string }[] = [];
  for (const { name, val } of walkFlags(tokenizeOrThrow(raw))) {
    if (name !== "--label" && name !== "-l") continue;
    const eq = val.indexOf("=");
    out.push(eq === -1 ? { key: val.trim(), value: "" } : { key: val.slice(0, eq).trim(), value: val.slice(eq + 1) });
  }
  return out;
}

export function assertSafeDockerOptions(raw: string | null | undefined, opts: { allowPrivileged?: boolean; allowProxyLabels?: boolean } = {}): void {
  if (!raw || !raw.trim()) return;
  // Host-escape / privilege class is RELAXED only when the INSTANCE OWNER opted this app in
  // (Application.allowPrivilegedDockerOptions). The owner owns the box, so --privileged/--device/--cap-add/
  // host namespaces/host binds/docker.sock/--security-opt are their call. The Tugra-integrity class below
  // (traefik.* labels, --label-file, --name, --env-file) stays blocked REGARDLESS — those hijack Tugra's
  // own routing/naming or read arbitrary host files, not a "my own box" prerogative. traefik.* labels alone have their own
  // instance-owner opt-in per app (Application.allowProxyLabels): the owner decides what may route on their proxy.
  const allow = opts.allowPrivileged === true;
  const proxyLabels = opts.allowProxyLabels === true;
  const odd = INVISIBLE_OR_CONTROL.exec(raw);
  if (odd) throw disallowed(`a control or invisible character (${showName(odd[0])}) is not accepted in Docker options`);
  const tokens = tokenizeOrThrow(raw);

  for (const { name, val } of walkFlags(tokens)) {
    if (name.startsWith("--") && name !== "--" && !LONG_FLAG_NAME.test(name)) throw disallowed(`"${showName(name)}" is not a Docker flag name`);
    // The container name is Tugra's whatever value follows: said before any name rule judges the value (a value written after a space
    // would otherwise read as an empty name).
    if (name === "--name") throw disallowed("--name (the container name is managed by Tugra)");
    // EVERY flag that carries a name goes through the one parser (docker-run-names.ts) and the one grammar (reserved-names.ts), whatever
    // the owner allowed: a tenant answering as the ingress proxy is an impersonation, not a host privilege.
    let use: { answers: string[]; plain: string[] } | null;
    try {
      use = dockerFlagNameUse(name, val);
    } catch (e) {
      if (e instanceof DockerOptionSyntaxError) throw disallowed(`${name} value is not one Docker accepts (${e.message})`);
      throw e;
    }
    for (const n of use?.answers ?? []) {
      const problem = tenantNameProblem(n);
      if (problem === "reserved") throw reservedFlag(name);
      if (problem) throw notPlainFlag(name, n);
    }
    for (const n of use?.plain ?? []) if (!isPlainName(n)) throw notPlainFlag(name, n);

    switch (name) {
      // ---- host-escape / privilege class: relaxed when `allow` (owner opted in) ----
      case "--privileged":
        if (allow) break;
        throw disallowed("--privileged");
      case "--cgroup-parent":
        if (allow) break;
        throw disallowed("--cgroup-parent");
      case "--device":
        if (allow) break;
        throw disallowed("--device (host device passthrough)");
      case "--device-cgroup-rule":
        if (allow) break;
        throw disallowed("--device-cgroup-rule (host device access)");
      case "--network":
      case "--net": {
        // read as Docker reads it (CSV, quotes, case): a name asked for through `alias=` is judged above, owner opt-in or not (see the names pass)
        let target: string;
        try {
          target = parseNetworkOpt(val).target;
        } catch (e) {
          if (e instanceof DockerOptionSyntaxError) throw disallowed(`${name} value is not one Docker accepts (${e.message})`);
          throw e;
        }
        if (allow) break;
        // `--network name=host` is the host network just like `--network host`: the namespace is judged on what Docker resolves
        if (dangerousNamespace(target) || dangerousNamespace(val)) throw disallowed(`${name} host/container`);
        break;
      }
      case "--pid":
      case "--ipc":
      case "--uts":
        if (allow) break;
        if (dangerousNamespace(val)) throw disallowed(`${name} host/container`);
        break;
      case "--userns":
      case "--cgroupns":
        if (allow) break;
        if (val.trim().toLowerCase() === "host") throw disallowed(`${name} host`);
        break;
      case "--cap-add":
        if (allow) break;
        if (!SAFE_CAPS.has(val.trim().toUpperCase().replace(/^CAP_/, ""))) {
          throw disallowed(
            val.trim().toUpperCase().replace(/^CAP_/, "") === "NET_RAW"
              ? "--cap-add NET_RAW (raw sockets are dropped from every container; only the instance owner can allow them for an app)"
              : `--cap-add of a non-allowlisted capability ${val}`,
          );
        }
        break;
      case "--volumes-from":
        if (allow) break;
        // Mounts ALL of another container's volumes into this one. Tugra's own managed containers (and the
        // agent) may carry docker.sock / sensitive host binds, so borrowing them is a host escape. There is
        // no safe sub-case to carve out — block the whole flag unless the owner opted in.
        throw disallowed("--volumes-from (inherits another container's mounts, incl. the agent's)");
      case "-v":
      case "--volume":
        if (allow) break;
        // short syntax: source[:target[:opts]] — a bare name (no leading /) is a named volume (safe).
        checkVolumeSource(val.split(":")[0], "bind");
        break;
      case "--mount": {
        if (allow) break;
        // CSV key=value list. The `type=` field is NOT trusted to decide whether to check: it can be cased
        // (Type=bind), duplicated (type=volume,type=bind) or omitted to dodge a type-gated check. Instead
        // check EVERY source/src value (case-insensitive, quote-tolerant) with checkVolumeSource — a named
        // volume isn't an absolute path so it no-ops, while any bind of a sensitive host path / docker.sock
        // throws regardless of the declared type.
        const re = /(?:^|,)\s*(?:source|src)\s*=\s*"?([^,"]*)"?/gi;
        let m: RegExpExecArray | null;
        while ((m = re.exec(val)) !== null) checkVolumeSource(m[1].trim(), "mount");
        break;
      }
      case "--security-opt":
        if (allow) break;
        if (/(seccomp|apparmor|systempaths)\s*[:=]\s*unconfined|label\s*[:=]\s*disable/i.test(val)) {
          throw disallowed("--security-opt disabling confinement");
        }
        break;
      // ---- Tugra-integrity / cross-tenant class: ALWAYS blocked, even with `allow` ----
      case "--label":
      case "-l":
        // Tugra owns the `traefik.*` label namespace — it is how ingress routing/middleware is wired on the
        // shared proxy network. A user-supplied `traefik.*` label is additive at `docker run`, so a member
        // with `apps:config` could declare a NEW router (`traefik.http.routers.x.rule=Host(`victim.com`)`)
        // that points ANOTHER team's hostname at their own container — a cross-tenant ingress hijack. Block
        // the namespace; non-traefik labels (monitoring, metadata) stay allowed.
        // The KEY is read by Go (Docker, Traefik): only printable ASCII, where its case rules and JavaScript's agree (see reserved-names.ts).
        if (!/^[\x20-\x7e]*$/.test(val.split("=")[0])) throw disallowed(`--label key "${showName(val.split("=")[0])}" is not plain ASCII`);
        if (val.split("=")[0].trim().toLowerCase().startsWith("traefik.")) {
          if (proxyLabels) break; // the instance owner allowed this app's own proxy labels
          throw disallowed("--label in the traefik.* namespace (would hijack shared ingress routing)");
        }
        {
          const key = val.split("=")[0].trim();
          const ns = reservedLabelNamespace(key);
          if (ns) {
            throw disallowed(
              `--label "${key}" is in the reserved ${ns}* namespace (${LABEL_NAMESPACE_WHY[ns]}); remove it from Custom Docker options`,
            );
          }
        }
        break;
      case "--label-file":
        // Labels from an unvalidated host file would bypass the traefik.* check above.
        throw disallowed("--label-file (labels from an unvalidated file could inject traefik routing)");
      case "--name":
        // The container name is managed by Tugra and is the key for every lifecycle op (stop/logs/health/
        // remove) and the Traefik service binding. Overriding it detaches the app from its own controls and
        // lets one app squat another's managed name.
        throw disallowed("--name (the container name is managed by Tugra)");
      case "--env-file":
        // `docker run --env-file <path>` reads a host file into the container env at run time, so an
        // arbitrary path (e.g. an agent-host secrets file) would be disclosed into the app's environment.
        throw disallowed("--env-file (could read an arbitrary host file into the container env)");
    }
  }
}
