/**
 * Shared env-var-name policy. `ENV_KEY_RE` and the reserved deny set were duplicated in the MCP tools;
 * this is the single source. Link-injected keys get an EXTRA deny list (names that would hijack the
 * container's runtime or Tugra's own wiring) — applied ONLY to database links, deliberately NOT retrofit
 * onto user-supplied env in v1 (that could reject keys already in use by migrated apps).
 */

/** A POSIX-ish env var name: a letter/underscore, then word characters. */
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A build-time variable / build-arg / build-secret name: POSIX identifier of at most 128 characters. The single definition. */
export const BUILD_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Env names are generous but not unbounded. */
export const ENV_KEY_MAX = 128;

/**
 * Names the regex admits but that poke at Object internals / read oddly in an env map. Rejected
 * explicitly as defence-in-depth (callers use own-property semantics, so this isn't a live pollution
 * vector, but an env var literally named `__proto__`/`constructor`/`prototype` is never legitimate).
 */
export const ENV_KEY_DENY = new Set(["__proto__", "constructor", "prototype"]);

/** Exact names a database link must never inject (would change how the container's process behaves). */
const LINK_DENY_EXACT = new Set(["PATH", "HOME", "SHELL", "PORT", "HOSTNAME", "IFS", "USER", "PWD"]);

/** Prefixes a database link must never inject (dynamic-linker hijacks + Tugra/Docker/Compose wiring). */
const LINK_DENY_PREFIX = ["LD_", "DYLD_", "COMPOSE_", "DOCKER_", "TUGRA_"];

/** Names (upper case) a program loader, a language runtime or a shell reads as "run this too": whoever sets one runs code inside the app. */
const RUNS_CODE = new Set([
  "PATH", "ENV", "BASH_ENV", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "PHP_INI_SCAN_DIR", "PHPRC",
  "DOTNET_STARTUP_HOOKS", "CORECLR_PROFILER_PATH",
]);

/** Does a variable of this name decide which code runs, instead of only configuring the app? */
export function envKeyRunsCode(k: string): boolean {
  const name = k.toUpperCase();
  return RUNS_CODE.has(name) || name.startsWith("LD_") || name.startsWith("DYLD_");
}

/** A syntactically valid, non-reserved env var name within the length cap. */
export function isValidEnvKey(k: string): boolean {
  return k.length > 0 && k.length <= ENV_KEY_MAX && ENV_KEY_RE.test(k) && !ENV_KEY_DENY.has(k);
}

/**
 * The injection boundary for USER-supplied env (NOT the strict POSIX `ENV_KEY_RE`). The env file is
 * `KEY=VALUE` lines joined by "\n", so the only key chars that actually corrupt it are `=` (splits the
 * pair), any whitespace/control char (a newline injects a whole new var; others read as garbage) and NUL.
 * Everything else printable — dots, dashes, colons — is a legitimate container env key (`spring.profiles.active`,
 * `my-app.setting`) that migrated apps already use, so the strict POSIX regex must NOT be retrofit onto them.
 */
export function isValidUserEnvKey(k: string): boolean {
  return (
    k.length > 0 &&
    k.length <= ENV_KEY_MAX &&
    !/[\s=\u0000-\u001f\u007f]/.test(k) && // no whitespace (incl. newline), '=', control chars or NUL
    !ENV_KEY_DENY.has(k)
  );
}

/** A user-supplied env VALUE that can't inject a second `--env-file` line: no newline, carriage return or NUL. */
export function isSafeEnvValue(v: string): boolean {
  return !/[\n\r\u0000]/.test(v);
}

/** A name a database link is allowed to inject: valid, and not one that would hijack the runtime. */
export function isLinkEnvKeyAllowed(k: string): boolean {
  if (!isValidEnvKey(k)) return false;
  if (LINK_DENY_EXACT.has(k)) return false;
  return !LINK_DENY_PREFIX.some((p) => k.startsWith(p));
}

/** Max utf8 size of ONE multiline value (the deploy script carries it base64-encoded inside one `bash -c` argument). */
export const ML_VALUE_MAX_BYTES = 16 * 1024;

/**
 * Exact (upper-cased) names that must never be placed in the environment of the root `docker` / `docker compose`
 * process. The multiline / compose-literal transport scopes the variable to that ONE CLI process
 * (`env KEY="$TUGRA_ML_0" docker ...`), so only names that change how that process (or the shell that launches it)
 * behaves are denied: shell-special and readonly names, locale/timezone/Go-runtime knobs, and the ssh/git names that
 * make a child process exec an arbitrary program. Ordinary secret names (SSH_PRIVATE_KEY, GIT_DEPLOY_KEY, SSL_KEY,
 * SSL_CERT, CURL_*) are allowed.
 */
const HOST_DENY_EXACT = new Set([
  // shell internals (readonly or special in bash; the `env` prefix keeps bash from ever evaluating them, this is defence in depth)
  "ENV", "BASH_ENV", "BASHOPTS", "SHELLOPTS", "PS1", "PS2", "PS3", "PS4", "PROMPT_COMMAND", "CDPATH", "GLOBIGNORE",
  "UID", "EUID", "PPID", "GROUPS", "RANDOM", "SECONDS", "LINENO", "FUNCNAME", "MAIL", "OPTIND", "OPTARG", "OPTERR",
  "POSIXLY_CORRECT", "SHLVL", "OLDPWD", "_",
  // process behaviour: locale, timezone, Go runtime
  "TMPDIR", "LANG", "LANGUAGE", "TZ", "GODEBUG",
  // TLS trust roots
  "SSL_CERT_FILE", "SSL_CERT_DIR", "SSLKEYLOGFILE",
  // ssh / git: names that make a child process run an arbitrary program or load an arbitrary config
  "SSH_AUTH_SOCK", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "SSH_AGENT_PID",
  "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_PROXY_COMMAND", "GIT_EXEC_PATH", "GIT_DIR", "GIT_WORK_TREE",
  "GIT_TEMPLATE_DIR", "GIT_EXTERNAL_DIFF", "GIT_EDITOR", "GIT_PAGER", "GIT_SEQUENCE_EDITOR",
]);

/** Upper-cased prefixes with the same meaning (bash internals, locale, BuildKit/buildx, XDG dirs, git config injection). */
const HOST_DENY_PREFIX = ["BASH", "LC_", "BUILDKIT_", "BUILDX_", "EXPERIMENTAL_BUILDKIT_", "XDG_", "GIT_CONFIG"];

/**
 * A name that may be placed in the environment of the root `docker` / `docker compose` process (multiline and
 * compose-literal transport: `env KEY="$TUGRA_ML_0" docker run ... -e KEY`). SECURITY-CRITICAL: a name that changes
 * how bash, docker, the dynamic linker or the proxy/TLS stack behave must never pass, because the value would then
 * steer the host-side command instead of the container. Case-insensitive. Strict POSIX on top of the link deny list.
 */
export function isHostExportSafeKey(k: string): boolean {
  if (!ENV_KEY_RE.test(k) || !isLinkEnvKeyAllowed(k)) return false;
  const u = k.toUpperCase();
  if (HOST_DENY_EXACT.has(u)) return false;
  if (HOST_DENY_PREFIX.some((p) => u.startsWith(p))) return false;
  if (u.endsWith("_PROXY")) return false; // HTTP_PROXY, HTTPS_PROXY, NO_PROXY, ALL_PROXY, ...
  // link-deny is case-sensitive on purpose for legacy callers; for host export the lower-case spellings matter too.
  if (["PATH", "HOME", "SHELL", "PORT", "HOSTNAME", "IFS", "USER", "PWD"].includes(u)) return false;
  if (["LD_", "DYLD_", "COMPOSE_", "DOCKER_", "TUGRA_"].some((p) => u.startsWith(p))) return false;
  return true;
}

/** A multiline-eligible VALUE: no NUL, at most ML_VALUE_MAX_BYTES of utf8. LF and CR are allowed. */
export function isSafeMultilineValue(v: string): boolean {
  return !v.includes("\u0000") && Buffer.byteLength(v, "utf8") <= ML_VALUE_MAX_BYTES;
}
