import { wrapHostExec } from "./patch-script";

/**
 * "Post-quantum SSH only" on a server: sshd keeps the hybrid key exchanges (ML-KEM or NTRU Prime together with X25519) and stops offering the
 * classical ones, so a recorded session cannot be opened later by breaking the elliptic curve alone.
 *
 * Nothing turns this on by itself. The owner reads what would change, starts a TRIAL, tries SSH from their own machines, and keeps it or not:
 *  - the setting is one drop-in of our own (SSH_KEX_DROPIN); nobody else's line is edited, and undoing it is removing the file;
 *  - before the file is written, the SERVER is made to undo it by itself: a timer after TRIAL_SEC, and a unit at boot for a server that
 *    restarts meanwhile. A lost connection to the hub ends in the old setting, not in a server nobody can log in to;
 *  - `sshd -t` must accept the file, `sshd -T` must show exactly our list, and a connection from the server to itself must still get through,
 *    or the file goes away again at once.
 * Open SSH sessions stay open: a reload only concerns new connections.
 *
 * All four are HOST scripts without arguments (operations of the agent's catalog, see fixed-ops.ts).
 */

/** Hybrid key exchanges, in the order sshd offers them. Only the ones the server's OpenSSH knows are written. */
export const PQ_KEX = ["mlkem768x25519-sha256", "sntrup761x25519-sha512", "sntrup761x25519-sha512@openssh.com"] as const;
/** Read before every other drop-in: for sshd the first value of an option wins. */
export const SSH_KEX_DROPIN = "/etc/ssh/sshd_config.d/00-tugra-kex.conf";
/** The transient timer (and service) that ends a trial. */
export const SSH_KEX_UNDO_UNIT = "tugra-ssh-kex-undo";
/** Ends a trial at boot, before sshd starts: the transient timer does not outlive a restart, the drop-in does. */
export const SSH_KEX_BOOT_UNIT = "tugra-ssh-kex-boot";
export const TRIAL_SEC = 15 * 60;
const TRIAL_MARK = "# tugra: trial until ";
const MAX_LOGINS = 20;

const BOOT_FILES = `/etc/systemd/system/${SSH_KEX_BOOT_UNIT}.service /etc/systemd/system/multi-user.target.wants/${SSH_KEX_BOOT_UNIT}.service`;
/** Neither command has a `$`, `%` or single quote: systemd reads them as one argument. No file is an undo that was cut off after removing it. */
const REMOVE_TRIAL = `if [ ! -f ${SSH_KEX_DROPIN} ] || grep -q "^${TRIAL_MARK}" ${SSH_KEX_DROPIN}; then rm -f ${SSH_KEX_DROPIN} ${BOOT_FILES};`;
/** What the server's own timer runs at the end of a trial. An sshd that cannot reload now (somebody else's line is wrong) is tried again until it
 *  can, or it would go on with the trial's list; one that does not run has nothing to reload. */
const UNDO_COMMAND =
  `${REMOVE_TRIAL} [ -d /run/sshd ] || mkdir -m 0755 /run/sshd; ` +
  "until sshd -t && { systemctl reload ssh || systemctl reload sshd || ! systemctl is-active ssh sshd; }; do sleep 30; done; fi";
// Not ordered before ssh.socket (that would be a cycle through basic.target); the service it starts is, and it is what reads the file.
const BOOT_UNIT = [
  "[Unit]",
  "Description=Tugra: end an SSH key exchange trial after a restart",
  "Before=ssh.service sshd.service",
  "[Service]",
  "Type=oneshot",
  `ExecStart=/bin/sh -c '${REMOVE_TRIAL} fi'`,
  "[Install]",
  "WantedBy=multi-user.target",
].join("\n");

const COMMON = [
  "export LC_ALL=C",
  `F=${SSH_KEX_DROPIN}; U=${SSH_KEX_UNDO_UNIT}; B=${SSH_KEX_BOOT_UNIT}.service`,
  // a socket-activated sshd that is not running has no privilege separation directory, and `sshd -t` / `sshd -T` refuse to work without it
  "command -v sshd >/dev/null 2>&1 && [ ! -d /run/sshd ] && mkdir -m 0755 /run/sshd 2>/dev/null",
  "kexnow() { sshd -T 2>/dev/null | awk '$1==\"kexalgorithms\"{print $2; exit}'; }",
  "sdok() { [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 && command -v systemd-run >/dev/null 2>&1; }",
  "incok() { grep -qiE '^[[:space:]]*Include[[:space:]]+\"?/etc/ssh/sshd_config\\.d/\\*\\.conf' /etc/ssh/sshd_config 2>/dev/null; }",
  'wanted() { q=$(ssh -Q kex 2>/dev/null); [ -n "$q" ] || q=$(kexnow | tr , "\\n"); w=; ' +
    `for k in ${PQ_KEX.join(" ")}; do if printf '%s\\n' "$q" | grep -qxF "$k"; then w="\${w:+$w,}$k"; fi; done; printf '%s' "$w"; }`,
  // RHEL's unit reloads without checking the file first, so the check is always ours. An sshd that is not running (socket-activated) has
  // nothing to reload; one that runs and does not reload is a failure.
  "reload() { sshd -t 2>/dev/null || return 1; systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || " +
    "{ ! systemctl is-active ssh >/dev/null 2>&1 && ! systemctl is-active sshd >/dev/null 2>&1; }; }",
  // the timer's job gets a moment to end; one that still waits for sshd's configuration to be right is stopped
  'disarm() { systemctl stop "$U.timer" 2>/dev/null; n=0; while systemctl is-active "$U.service" >/dev/null 2>&1 && [ "$n" -lt 10 ]; do sleep 1; n=$((n+1)); done; systemctl stop "$U.service" 2>/dev/null; systemctl reset-failed "$U.service" 2>/dev/null; ' +
    '[ ! -f "/etc/systemd/system/$B" ] || { systemctl disable "$B" >/dev/null 2>&1; rm -f "/etc/systemd/system/$B"; systemctl daemon-reload 2>/dev/null; }; :; }',
];

/**
 * READ-ONLY (it may create the empty /run/sshd). Markers:
 *   TUGRA_SK_SSHD=1|0  TUGRA_SK_SYSTEMD=1|0  TUGRA_SK_INCLUDE=1|0
 *   TUGRA_SK_VERSION=<OpenSSH_9.6p1>          TUGRA_SK_PORT=<n> (one per port)
 *   TUGRA_SK_NOW=<a,b>  TUGRA_SK_WANT=<a,b>   what sshd offers, and what would be left
 *   TUGRA_SK_FILE=none|trial <epoch>|kept     TUGRA_SK_TIMER=1|0
 *   TUGRA_SK_LOGINS=1|0                       the journal can be read (at most the last 30 days are)
 *   TUGRA_SK_LOGIN <count> <user> <address>   who logged in over SSH
 *   TUGRA_SK_END                              last
 */
export function buildSshKexReadScript(): string {
  return [
    ...COMMON,
    "if command -v sshd >/dev/null 2>&1; then echo TUGRA_SK_SSHD=1; else echo TUGRA_SK_SSHD=0; fi",
    "if sdok; then echo TUGRA_SK_SYSTEMD=1; else echo TUGRA_SK_SYSTEMD=0; fi",
    "if incok; then echo TUGRA_SK_INCLUDE=1; else echo TUGRA_SK_INCLUDE=0; fi",
    "echo \"TUGRA_SK_VERSION=$(ssh -V 2>&1 | head -n 1 | sed 's/[ ,].*//')\"",
    "sshd -T 2>/dev/null | awk '$1==\"port\"{print \"TUGRA_SK_PORT=\" $2}'",
    // a port set on ssh.socket (Ubuntu) is not in sshd's own configuration
    "if systemctl is-active ssh.socket >/dev/null 2>&1; then systemctl show ssh.socket -p Listen 2>/dev/null | sed -n 's/^.*:\\([0-9][0-9]*\\) (Stream).*$/TUGRA_SK_PORT=\\1/p'; fi",
    'echo "TUGRA_SK_NOW=$(kexnow)"',
    'echo "TUGRA_SK_WANT=$(wanted)"',
    `if [ ! -f "$F" ]; then echo TUGRA_SK_FILE=none; elif u=$(sed -n 's/^${TRIAL_MARK}\\([0-9]*\\)$/\\1/p' "$F") && [ -n "$u" ]; then echo "TUGRA_SK_FILE=trial $u"; else echo TUGRA_SK_FILE=kept; fi`,
    'if systemctl is-active "$U.timer" >/dev/null 2>&1; then echo TUGRA_SK_TIMER=1; else echo TUGRA_SK_TIMER=0; fi',
    // -o cat: the line is sshd's own message, so a name somebody made up for a failed login can never start it
    // Newest first, so a journal too long to read in time still gives the recent ones.
    "J=; if timeout 5 journalctl -q --no-pager -o cat -n 1 2>/dev/null | grep -q .; then echo TUGRA_SK_LOGINS=1; " +
      "J=$(timeout 15 journalctl -q -r --no-pager -o cat -t sshd -t sshd-session --since '30 days ago' 2>/dev/null | grep -aE '^Accepted [^ ]+ for [^ ]+ from [^ ]+ port ' | head -n 5000); else echo TUGRA_SK_LOGINS=0; fi",
    `[ -z "$J" ] || printf '%s\\n' "$J" | awk '{c[$4 " " $6]++} END{for (k in c) print "TUGRA_SK_LOGIN " c[k] " " k}' | sort -k2,2nr | head -n ${MAX_LOGINS}`,
    "echo TUGRA_SK_END",
  ].join("\n");
}

export const SSH_KEX_TRIAL_CODES = ["trial", "already", "no_sshd", "no_systemd", "no_include", "unsupported", "check_failed", "timer_failed", "overridden", "probe_failed"] as const;
export type SshKexTrialCode = (typeof SSH_KEX_TRIAL_CODES)[number];

/**
 * Start a trial. Prints `TUGRA_SK_TRIAL=<code>`; on every code but `trial` and `already` the setting is gone again. The timer and the boot unit
 * go last, and stay when sshd may run with the trial's list and does not reload: they get it back to the old one.
 */
export function buildSshKexTrialScript(): string {
  return [
    ...COMMON,
    'say() { echo "TUGRA_SK_TRIAL=$1"; exit 0; }',
    'T=; back() { rm -f "$F"; if reload || [ -z "$T" ]; then disarm; fi; say "$1"; }',
    // a key exchange with only our list, no login: "Permission denied" means it got through
    'probe() { P=$(sshd -T 2>/dev/null | awk \'$1=="port"{print $2; exit}\'); ' +
      'o=$(ssh -F /dev/null -o KexAlgorithms="$W" -o BatchMode=yes -o PreferredAuthentications=none -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=3 -p "${P:-22}" root@127.0.0.1 true </dev/null 2>&1) && return 0; ' +
      'case "$o" in *"Permission denied"*) return 0;; esac; return 1; }',
    "command -v sshd >/dev/null 2>&1 || say no_sshd",
    "sdok || say no_systemd",
    "incok || say no_include",
    '[ ! -f "$F" ] || say already',
    'W=$(wanted); [ -n "$W" ] || say unsupported',
    "if probe; then L=1; else L=0; fi",
    "disarm",
    "umask 022",
    // both armed before the file exists: from its first moment on the server undoes it by itself, whatever happens to this script or the hub
    `cat > "/etc/systemd/system/$B" <<'TUGRA_UNIT' || back timer_failed\n${BOOT_UNIT}\nTUGRA_UNIT`,
    'systemctl enable "$B" >/dev/null 2>&1 || back timer_failed',
    // on the disk before the setting is: a power cut must not leave the setting without the unit that ends it
    'sync "/etc/systemd/system/$B" /etc/systemd/system /etc/systemd/system/multi-user.target.wants 2>/dev/null || sync',
    `systemd-run --unit "$U" --on-active=${TRIAL_SEC}s --collect --quiet --description 'Tugra: end of the SSH key exchange trial' /bin/sh -c '${UNDO_COMMAND}' >/dev/null 2>&1 || back timer_failed`,
    `printf '# Set by Tugra: only post-quantum hybrid key exchanges. Removing this file and reloading sshd undoes it.\\n${TRIAL_MARK}%s\\nKexAlgorithms %s\\n' "$(($(date +%s) + ${TRIAL_SEC}))" "$W" > "$F.new" && mv "$F.new" "$F" || { rm -f "$F.new"; back check_failed; }`,
    "sshd -t 2>/dev/null || back check_failed",
    '[ "$(kexnow)" = "$W" ] || back overridden',
    "T=1; reload || back check_failed",
    // only when the same connection worked before (sshd may not listen on the loopback address); a few tries, the reload takes a moment
    'if [ "$L" = 1 ]; then n=0; sleep 1; until probe; do n=$((n+1)); [ "$n" -lt 6 ] || back probe_failed; sleep 2; done; fi',
    "say trial",
  ].join("\n");
}

/**
 * Keep a trial: `TUGRA_SK_KEEP=kept`, `gone` when it had already ended, `failed` when it goes on as a trial (and still ends by itself), or
 * `not_loaded` when the setting is kept but sshd did not reload.
 */
export function buildSshKexKeepScript(): string {
  return [
    ...COMMON,
    '[ -f "$F" ] || { disarm; echo TUGRA_SK_KEEP=gone; exit 0; }',
    // while it is still a trial: an sshd that cannot reload is found before anything is kept
    "reload || { echo TUGRA_SK_KEEP=failed; exit 0; }",
    "umask 022",
    // the mark first, the timer after: when the file cannot be written (a full disk), the trial still ends by itself
    `grep -v '^${TRIAL_MARK}' "$F" > "$F.new" && mv "$F.new" "$F" || { rm -f "$F.new"; echo TUGRA_SK_KEEP=failed; exit 0; }`,
    "disarm",
    // the timer may have run in between: what counts is the file that is left, and sshd is made to agree with it
    '[ -f "$F" ] || { reload; echo TUGRA_SK_KEEP=gone; exit 0; }',
    "if reload; then echo TUGRA_SK_KEEP=kept; else echo TUGRA_SK_KEEP=not_loaded; fi",
  ].join("\n");
}

/**
 * Back to what sshd offered before: `TUGRA_SK_UNDO=undone|none|reload_failed`. The file goes first and the timer and boot unit last: cut off
 * anywhere, a trial still ends by itself. They also stay when sshd did not reload, which the timer then tries again.
 */
export function buildSshKexUndoScript(): string {
  return [
    ...COMMON,
    'R=none; [ ! -f "$F" ] || { rm -f "$F"; R=undone; }',
    // also without a file: an undo before this one may have removed it without getting sshd to reload
    'if reload; then disarm; echo "TUGRA_SK_UNDO=$R"; else echo TUGRA_SK_UNDO=reload_failed; fi',
  ].join("\n");
}

const HOST_EXEC = { deadlineSec: 55, killSec: 5 };
export const buildSshKexReadCommand = (): string => wrapHostExec(buildSshKexReadScript(), HOST_EXEC);
export const buildSshKexTrialCommand = (): string => wrapHostExec(buildSshKexTrialScript(), HOST_EXEC);
export const buildSshKexKeepCommand = (): string => wrapHostExec(buildSshKexKeepScript(), HOST_EXEC);
export const buildSshKexUndoCommand = (): string => wrapHostExec(buildSshKexUndoScript(), HOST_EXEC);

export interface SshKexRead {
  sshd: boolean;
  systemd: boolean;
  include: boolean;
  version: string | null;
  ports: number[];
  now: string[];
  want: string[];
  file: "none" | "trial" | "kept";
  /** Unix seconds at which the trial was to end. */
  trialUntil: number | null;
  timer: boolean;
  /** null: the server's journal could not be read. */
  logins: Array<{ count: number; user: string; address: string }> | null;
}

const KEX_NAME = /^[a-z0-9][a-z0-9@._-]{1,79}$/;

/** null when the script did not run to its end. */
export function parseSshKexRead(output: string): SshKexRead | null {
  const lines = output.split("\n").map((l) => l.replace(/\r$/, ""));
  if (!lines.includes("TUGRA_SK_END")) return null;
  const val = (k: string) => lines.find((l) => l.startsWith(`TUGRA_SK_${k}=`))?.slice(`TUGRA_SK_${k}=`.length) ?? "";
  const list = (k: string) => val(k).split(",").filter((x) => KEX_NAME.test(x));
  const file = /^(none|kept|trial)(?: (\d{1,12}))?$/.exec(val("FILE"));
  const version = val("VERSION");
  const logins = lines.flatMap((l) => {
    const m = /^TUGRA_SK_LOGIN (\d{1,9}) ([A-Za-z0-9_.@\\-]{1,64}) ([0-9A-Fa-f.:]{2,45})(?:%[\w.-]+)?$/.exec(l);
    return m ? [{ count: Number(m[1]), user: m[2], address: m[3] }] : [];
  });
  return {
    sshd: val("SSHD") === "1",
    systemd: val("SYSTEMD") === "1",
    include: val("INCLUDE") === "1",
    version: /^OpenSSH_[\w.]{1,20}$/.test(version) ? version.replace("_", " ") : null,
    ports: [...new Set(lines.flatMap((l) => (/^TUGRA_SK_PORT=\d{1,5}$/.test(l) ? [Number(l.slice("TUGRA_SK_PORT=".length))] : [])))],
    now: list("NOW"),
    want: list("WANT"),
    file: (file?.[1] as SshKexRead["file"] | undefined) ?? "none",
    trialUntil: file?.[1] === "trial" && file[2] ? Number(file[2]) : null,
    timer: val("TIMER") === "1",
    logins: val("LOGINS") === "1" ? logins : null,
  };
}

export function parseSshKexTrial(output: string): SshKexTrialCode | null {
  const v = /^TUGRA_SK_TRIAL=([a-z_]+)\r?$/m.exec(output)?.[1];
  return SSH_KEX_TRIAL_CODES.find((c) => c === v) ?? null;
}
export const parseSshKexKeep = (output: string): string | null => /^TUGRA_SK_KEEP=(kept|gone|failed|not_loaded)\r?$/m.exec(output)?.[1] ?? null;
export const parseSshKexUndo = (output: string): string | null => /^TUGRA_SK_UNDO=(undone|none|reload_failed)\r?$/m.exec(output)?.[1] ?? null;
