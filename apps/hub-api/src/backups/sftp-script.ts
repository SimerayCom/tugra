/**
 * Every shell command that talks to an SFTP backup destination: the agent's curl (libssh2), one connection per command. Each command is a
 * self-contained subshell. The credentials reach curl through a file descriptor (never an argument, so never `ps`), a private key through a
 * 0600 temporary file the same command removes (no EXIT trap: the scripts have their own). The server's host key is pinned by its SHA-256
 * fingerprint: a different key stops curl before it authenticates.
 *
 * A `key` is the object's name under the destination's directory. It may carry a shell variable of the script (`$__d`, `$__f`), expanded when
 * the command runs; everything else is quoted.
 *
 * Pure (no I/O): shell text only.
 */
import { shq, type SftpConfig } from "./destination";

const CONNECT_SEC = 20;
/** The longest a control command (rename, list, delete) may take. A transfer has no such limit: the stall watcher covers it. */
const CONTROL_SEC = 60;

/** A clear reason instead of curl's "Protocol sftp not supported". */
const SUPPORT = `curl -V 2>/dev/null | grep -E '^Protocols:.* sftp( |$)' >/dev/null || { echo "TUGRA: curl on this host cannot speak SFTP; update the agent" >&2; exit 6; }`;

const KEY_PREFIX = "tugra-sftp-key.";
const TMP = `"\${TMPDIR:-/tmp}`;

const VAR = /(\$__[a-z]+)/;
/** One shell word of `text`: literal pieces quoted, the script's `$__x` variables expanded. */
function word(text: string, literal: (s: string) => string = (s) => s): string {
  return text
    .split(VAR)
    .map((p, i) => (i % 2 ? `"${p}"` : p === "" ? "" : shq(literal(p))))
    .join("");
}

/** The path under the login directory (or from the root), without empty and `.` segments. */
function remotePath(s: SftpConfig, key: string): { absolute: boolean; path: string } {
  const segments = `${s.path}/${key}`.split("/").filter((p) => p !== "" && p !== ".");
  if (segments.includes("..")) throw new Error("an SFTP path cannot contain a '..' segment");
  return { absolute: s.path.startsWith("/"), path: segments.join("/") };
}

const authority = (host: string, port: number): string => `${host.includes(":") ? `[${host}]` : host}:${port}`;

function url(s: SftpConfig, key: string, dir = false): string {
  const { absolute, path } = remotePath(s, key);
  // only the path's own characters are percent-encoded; the script's variables stay as they are
  const encoded = path
    .split(VAR)
    .map((p, i) => (i % 2 ? p : p.split("/").map(encodeURIComponent).join("/")))
    .join("");
  return word(`sftp://${authority(s.host, s.port)}/${absolute ? "" : "~/"}${encoded}${dir && path ? "/" : ""}`);
}

/** A path inside a `-Q` command: double-quoted for curl's SFTP command parser. */
function quoted(s: SftpConfig, key: string): string {
  const { absolute, path } = remotePath(s, key);
  return `"${`${absolute ? "/" : ""}${path || "."}`.replace(/["\\]/g, "\\$&")}"`;
}

/** A value of a curl config line (`name = "…"`). */
const cfg = (v: string): string => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** curl with the destination's credentials and pinned host key, as one subshell. */
function curl(s: SftpConfig, args: string, maxSec: number | null = CONTROL_SEC, before: string[] = []): string {
  const lines = [shq(`user = ${cfg(`${s.username}:${s.password}`)}`), shq(`hostpubsha256 = ${cfg(s.hostKey)}`)];
  const steps = [SUPPORT, ...before];
  if (s.privateKey) {
    const pem = `${s.privateKey.replace(/\r\n?/g, "\n").trim()}\n`;
    steps.push(
      // a run that was killed could not remove its key file: a key is only read while connecting, so an old one is nobody's
      `find ${TMP}" -maxdepth 1 -name '${KEY_PREFIX}*' -mmin +60 -delete 2>/dev/null || true`,
      `__k=$(mktemp ${TMP}/${KEY_PREFIX}XXXXXX") || exit 1`,
      `printf '%s' ${shq(Buffer.from(pem, "utf8").toString("base64"))} | base64 -d > "$__k" || { rm -f "$__k"; exit 1; }`,
    );
    lines.push(`"key = \\"$__k\\""`);
  }
  const limit = maxSec === null ? "" : ` --max-time ${maxSec}`;
  steps.push(
    `__xrc=0`,
    `curl -q -sS -g --connect-timeout ${CONNECT_SEC}${limit} -K /dev/fd/3 ${args} 3< <(printf '%s\\n' ${lines.join(" ")}) || __xrc=$?`,
    ...(s.privateKey ? [`rm -f "$__k"`] : []),
    `exit "$__xrc"`,
  );
  // in braces: a script captures these with `$(…)`, where a bare `(` right after it would read as `$((` arithmetic
  return `{ ( ${steps.join("; ")} ); }`;
}

export const sftpPartKey = (key: string): string => `${key}.part`;

/** stdin into `<key>.part` (its directories are made). Readable by the login alone: a dump holds the data and password hashes. */
export function sftpPut(s: SftpConfig, key: string, maxSec: number | null = null): string {
  return curl(s, `--ftp-create-dirs --create-file-mode 0600 -T - ${url(s, sftpPartKey(key))}`, maxSec);
}

const parentOf = (key: string): string => key.split("/").slice(0, -1).join("/");
const nameOf = (key: string): string => key.split("/").pop() ?? key;

/** `<key>.part` takes the final name. Run only after the whole pipeline succeeded. */
export function sftpCommit(s: SftpConfig, key: string): string {
  const rename = `-rename ${quoted(s, sftpPartKey(key))} ${quoted(s, key)}`;
  return curl(s, `-Q ${word(rename)} -l -o /dev/null ${url(s, parentOf(key), true)} </dev/null`);
}

/** `producer | upload`, as one group: a failure anywhere removes the partial object and keeps its status (pipefail). */
export function sftpStore(s: SftpConfig, key: string, producer: string, maxSec: number | null = null): string {
  return `{ ${producer} | ${sftpPut(s, key, maxSec)} || { __xrc=$?; ${sftpRemove(s, [sftpPartKey(key)])} >/dev/null 2>&1 || true; exit "$__xrc"; }; }`;
}

export function sftpCat(s: SftpConfig, key: string, maxSec: number | null = null): string {
  return curl(s, `${url(s, key)} </dev/null`, maxSec);
}

/** The names in a directory, one per line; `long` gives `ls -l` lines (the size is column 5). */
export function sftpList(s: SftpConfig, dirKey: string, opts: { long?: boolean; maxSec?: number } = {}): string {
  return curl(s, `${opts.long ? "" : "-l "}${url(s, dirKey, true)} </dev/null`, opts.maxSec ?? CONTROL_SEC);
}

/** Exit 0 when the object is there. */
export function sftpExists(s: SftpConfig, key: string): string {
  return `{ ${sftpList(s, parentOf(key))} | grep -Fx -- ${word(nameOf(key))} >/dev/null; }`;
}

/** Prints the object's size in bytes; non-zero when it is not there. (`curl -I` gives none for SFTP.) */
export function sftpSize(s: SftpConfig, key: string): string {
  return `{ ${sftpList(s, parentOf(key), { long: true })} | awk -v n=${word(nameOf(key))} '$1 ~ /^-/ && $NF == n { print $5; f = 1 } END { exit !f }'; }`;
}

/** Remove the named objects; one that is not there is no error. */
export function sftpRemove(s: SftpConfig, keys: string[]): string {
  const quotes = keys.map((k) => `-Q ${word(`-*rm ${quoted(s, k)}`)}`).join(" ");
  return curl(s, `${quotes} -l -o /dev/null ${url(s, "", true)} </dev/null`);
}

/** Remove a flat directory of objects (a backup's `<file>.d/`) and the directory itself; nothing to do when it is not there. */
export function sftpRemoveDir(s: SftpConfig, dirKey: string): string {
  const { absolute, path } = remotePath(s, dirKey);
  const file = `-*rm "${absolute ? "/" : ""}${path}/`;
  return curl(s, `"\${__q[@]}" -l -o /dev/null ${url(s, "", true)} </dev/null`, CONTROL_SEC, [
    `__lst=$(${sftpList(s, dirKey)} 2>/dev/null) || exit 0`,
    `__q=()`,
    `for __f in $__lst; do case "$__f" in .|..|*[!A-Za-z0-9_.-]*) continue;; esac; __q+=(-Q ${shq(file)}"$__f"'"'); done`,
    `__q+=(-Q ${shq(`-*rmdir ${quoted(s, dirKey)}`)})`,
  ]);
}

/** The connection test: a small object is written, renamed, seen and removed, which is everything a backup needs of the server. */
export function sftpTestScript(s: SftpConfig, nonce: string): string {
  const key = `.tugra-test-${nonce.replace(/[^A-Za-z0-9]/g, "")}`;
  return ["set -e", "set -o pipefail", sftpStore(s, key, "printf tugra", CONTROL_SEC), sftpCommit(s, key), sftpExists(s, key), sftpRemove(s, [key])].join("\n");
}

/**
 * Read the server's host key fingerprint the way curl will check it (libssh2 picks the key type): connect with a deliberately wrong one and
 * read the real one from the refusal. The connection ends there, before any login, and no credential is in the script.
 */
export function sftpHostKeyScript(host: string, port: number): string {
  return [SUPPORT, `curl -q -sS -g --connect-timeout ${CONNECT_SEC} --max-time 30 --hostpubsha256 ${"A".repeat(43)} ${shq(`sftp://${authority(host, port)}/`)} </dev/null 2>&1 || true`].join("\n");
}

export function parseSftpHostKey(output: string): string | null {
  return /Remote ([A-Za-z0-9+/]{43})=? is not equal/.exec(output)?.[1] ?? null;
}
