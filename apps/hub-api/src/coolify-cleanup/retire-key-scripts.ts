/**
 * Taking Coolify's SSH key off a server Tugra took over (Coolify hub takeover, lane G), the second half of "retire from Coolify".
 * Done by hand on 19 servers on 3 Dec 2026 first; the order is the point:
 *
 *  1. On the COOLIFY HOST: the fingerprint of the one private key Coolify uses for this server (`ssh-keygen -y | ssh-keygen -lf`). The key
 *     itself never leaves the host; only its SHA256 fingerprint does.
 *  2. On the SERVER, through its own agent (so Tugra's access never depends on SSH): authorized_keys is copied to /root/tugra-backups,
 *     the owner's own public key is added when given, and only the lines whose fingerprint is Coolify's are taken out. The last key of
 *     the file is never taken out: without another key root would have no SSH at all. Optionally password logins are turned off in a
 *     drop-in of our own, checked with `sshd -t` (removed again when the check fails) before sshd reloads.
 *  3. On the COOLIFY HOST again: Coolify's key must now be refused by the server ("Permission denied").
 */

export const RK = {
  fp: "TUGRA_RK_FP ",
  keys: "TUGRA_RK_KEYS ",
  harden: "TUGRA_RK_HARDEN ",
  probe: "TUGRA_RK_PROBE ",
} as const;

const KEY_UUID_RE = /^[a-z0-9]{20,40}$/;
const FP_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const STAMP_RE = /^\d{8}T\d{6}Z$/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_RE = /^[0-9a-fA-F:]{2,39}$/;
/** A public key line the owner may add: type, base64 body, optional plain comment. No options prefix (command=, from=...). */
const PUBKEY_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]{40,1200}={0,3}(?: [A-Za-z0-9@._+-]{1,100})?$/;

export class RetireKeyInputError extends Error {}

export const HARDEN_DROPIN = "/etc/ssh/sshd_config.d/00-tugra-hardening.conf";
export const KEY_BACKUP_DIR = "/root/tugra-backups";

export function isPublicKeyLine(s: string): boolean {
  return PUBKEY_RE.test(s.trim());
}

/** On the Coolify host: the SHA256 fingerprint of the key Coolify uses for this server. */
export function buildKeyFingerprintScript(keyUuid: string): string {
  if (!KEY_UUID_RE.test(keyUuid)) throw new RetireKeyInputError("invalid key uuid");
  const f = `/data/coolify/ssh/keys/ssh_key@${keyUuid}`;
  return [`[ -f ${f} ] || { echo "${RK.fp}missing"; exit 0; }`, `fp=$(ssh-keygen -y -f ${f} 2>/dev/null | ssh-keygen -lf - 2>/dev/null | awk '{print $2}')`, `echo "${RK.fp}\${fp:-unreadable}"`].join("\n");
}

export function parseFingerprint(output: string): string | "missing" | "unreadable" {
  const line = output
    .split("\n")
    .map((l) => l.replace(/\r$/, "").trim())
    .find((l) => l.startsWith(RK.fp));
  const v = line ? line.slice(RK.fp.length).trim() : "unreadable";
  return v === "missing" ? "missing" : FP_RE.test(v) ? v : "unreadable";
}

/**
 * On the server (host namespaces): back up authorized_keys, add the owner's key when given, take out Coolify's lines, never the last key.
 * Prints `TUGRA_RK_KEYS <before> <removed> <after> <added> <state>`; state is ok | last_key | none | nofile | mismatch.
 */
export function buildKeyRemoveScript(fp: string, stamp: string, opts: { addPublicKey?: string | null; harden?: boolean } = {}): string {
  if (!FP_RE.test(fp)) throw new RetireKeyInputError("invalid fingerprint");
  if (!STAMP_RE.test(stamp)) throw new RetireKeyInputError("invalid stamp");
  const add = opts.addPublicKey?.trim() ?? "";
  if (add && !PUBKEY_RE.test(add)) throw new RetireKeyInputError("invalid public key");
  const lines = [
    "set -e",
    "umask 077",
    "F=/root/.ssh/authorized_keys",
    `[ -f "$F" ] || { echo "${RK.keys}0 0 0 0 nofile"; exit 0; }`,
    `mkdir -p ${KEY_BACKUP_DIR}; cp -p "$F" ${KEY_BACKUP_DIR}/authorized_keys-${stamp}`,
    `FP='${fp}'`,
    `cnt() { grep -cvE '^\\s*(#|$)' "$1" || true; }`,
    'before=$(cnt "$F")',
    "added=0",
  ];
  if (add) {
    // the owner's key, once: its body is compared, not the comment
    const body = add.split(" ")[1];
    lines.push(`grep -qF '${body}' "$F" || { printf '%s\\n' '${add}' >> "$F"; added=1; }`);
  }
  lines.push(
    'T=$(mktemp /root/.ssh/.ak.XXXXXX)',
    "removed=0",
    'while IFS= read -r line || [ -n "$line" ]; do',
    `  case "$line" in ''|'#'*) printf '%s\\n' "$line" >> "$T"; continue;; esac`,
    `  f=$(printf '%s\\n' "$line" | ssh-keygen -lf - 2>/dev/null | awk '{print $2}')`,
    '  if [ "$f" = "$FP" ]; then removed=$((removed+1)); else printf \'%s\\n\' "$line" >> "$T"; fi',
    'done < "$F"',
    'after=$(cnt "$T"); kept=$(cnt "$F")',
    // nothing of Coolify's / it would be the last key / the count does not add up: the file stays as it is (the owner's key, if added, stays)
    'if [ "$removed" -eq 0 ]; then st=none; elif [ "$after" -lt 1 ]; then st=last_key; elif [ $((before + added - removed)) -ne "$after" ]; then st=mismatch; else st=ok; fi',
    'if [ "$st" = ok ]; then chown root:root "$T"; chmod 600 "$T"; mv "$T" "$F"; chmod 700 /root/.ssh; kept=$after; else rm -f "$T"; removed=0; fi',
    `echo "${RK.keys}$before $removed $kept $added $st"`,
  );
  if (opts.harden) {
    lines.push(
      // passwords go off only while a key still lets root in
      `if [ "$kept" -lt 1 ]; then echo "${RK.harden}unknown"; exit 0; fi`,
      `if ! grep -qE '^\\s*Include\\s+/etc/ssh/sshd_config.d/\\*\\.conf' /etc/ssh/sshd_config 2>/dev/null; then echo "${RK.harden}no_include"; exit 0; fi`,
      `printf '# Tugra: key-only root login, no passwords.\\nPasswordAuthentication no\\nKbdInteractiveAuthentication no\\nPermitRootLogin prohibit-password\\n' > ${HARDEN_DROPIN}.new`,
      `chmod 644 ${HARDEN_DROPIN}.new; [ -f ${HARDEN_DROPIN} ] && cp -p ${HARDEN_DROPIN} ${KEY_BACKUP_DIR}/00-tugra-hardening.conf-${stamp}; mv ${HARDEN_DROPIN}.new ${HARDEN_DROPIN}`,
      `if ! sshd -t 2>/dev/null; then rm -f ${HARDEN_DROPIN}; echo "${RK.harden}check_failed"; exit 0; fi`,
      "systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true",
      `pa=$(sshd -T 2>/dev/null | awk '/^passwordauthentication /{print $2}')`,
      `echo "${RK.harden}\${pa:-unknown}"`,
    );
  }
  return lines.join("\n");
}

export type KeyRemoveState = "ok" | "last_key" | "none" | "nofile" | "mismatch" | "unreadable";
export interface KeyRemoveResult {
  before: number;
  removed: number;
  after: number;
  added: boolean;
  state: KeyRemoveState;
  /** Password logins after the hardening: "no" is off; null when it was not asked for. */
  harden: "no" | "yes" | "no_include" | "check_failed" | "unknown" | null;
}

export function parseKeyRemove(output: string): KeyRemoveResult {
  let res: KeyRemoveResult = { before: 0, removed: 0, after: 0, added: false, state: "unreadable", harden: null };
  for (const raw of output.split("\n")) {
    const l = raw.replace(/\r$/, "").trim();
    const m = /^TUGRA_RK_KEYS (\d+) (\d+) (\d+) ([01]) (ok|last_key|none|nofile|mismatch)$/.exec(l);
    if (m) res = { ...res, before: Number(m[1]), removed: Number(m[2]), after: Number(m[3]), added: m[4] === "1", state: m[5] as KeyRemoveState };
    const h = /^TUGRA_RK_HARDEN (no|yes|no_include|check_failed|unknown)$/.exec(l);
    if (h) res = { ...res, harden: h[1] as KeyRemoveResult["harden"] };
  }
  return res;
}

/** On the Coolify host: does the server still take Coolify's key? `denied` is the goal. */
export function buildKeyProbeScript(keyUuid: string, ip: string, port: number, user: string): string {
  if (!KEY_UUID_RE.test(keyUuid)) throw new RetireKeyInputError("invalid key uuid");
  if (!(IPV4_RE.test(ip) || IPV6_RE.test(ip))) throw new RetireKeyInputError("invalid address");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RetireKeyInputError("invalid port");
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new RetireKeyInputError("invalid user");
  return [
    `out=$(ssh -i /data/coolify/ssh/keys/ssh_key@${keyUuid} -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10 -p ${port} ${user}@${ip} true </dev/null 2>&1) && { echo "${RK.probe}accepted"; exit 0; }`,
    `case "$out" in *"Permission denied"*) echo "${RK.probe}denied";; *) echo "${RK.probe}unreachable";; esac`,
  ].join("\n");
}

export function parseProbe(output: string): "denied" | "accepted" | "unreachable" {
  const l = output
    .split("\n")
    .map((x) => x.replace(/\r$/, "").trim())
    .find((x) => x.startsWith(RK.probe));
  const v = l?.slice(RK.probe.length);
  return v === "denied" || v === "accepted" ? v : "unreachable";
}
