import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandCarriesSecrets } from "../agent-gateway/sensitive-command";
import { destinationSecrets, type SftpConfig } from "./destination";
import { parseSftpHostKey, sftpCommit, sftpExists, sftpHostKeyScript, sftpList, sftpPut, sftpRemove, sftpSize, sftpStore } from "./sftp-script";

const HOSTKEY = "h".repeat(43);
const PASSWORD = 'p w"d\\x\'y:$z';
const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\r\nAAAAB3NzaC1yc2EAAAADAQABAAAB\r\n-----END OPENSSH PRIVATE KEY-----";
const cfg = (over: Partial<SftpConfig> = {}): SftpConfig => ({ host: "files.example.com", port: 22, username: "backup", password: PASSWORD, privateKey: "", path: "tugra/db", hostKey: HOSTKEY, ...over });

/** A fake curl that records its arguments, the config it was handed on fd 3 and the key file that config names. */
const FAKE = `#!/bin/bash
if [ "$1" = "-V" ]; then echo "Protocols: file http \${NO_SFTP:-sftp }smb"; exit 0; fi
printf '%s\\n' "$@" >> "$LOG/args"
cat <&3 > "$LOG/config"
k=$(sed -n 's/^key = "\\(.*\\)"$/\\1/p' "$LOG/config")
if [ -n "$k" ]; then cp "$k" "$LOG/keycopy"; ls -l "$k" | cut -c1-10 > "$LOG/keymode"; fi
case "$*" in *"-T -"*) cat >> "$LOG/stdin" ;; *) [ -n "\${LISTING:-}" ] && printf '%s\\n' "$LISTING" ;; esac
exit \${CURL_EXIT:-0}
`;

describe("SFTP commands", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sftp-"));
    writeFileSync(join(dir, "curl"), FAKE);
    chmodSync(join(dir, "curl"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (script: string, env: Record<string, string> = {}) =>
    spawnSync("bash", ["-c", `set -o pipefail\n${script}`], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: dir, TMPDIR: dir, ...env } });
  const log = (name: string) => readFileSync(join(dir, name), "utf8");

  it("the password reaches curl through the config only, quoted the way curl reads it", () => {
    expect(run(`echo data | ${sftpPut(cfg(), "db1/a.gz")}`).status).toBe(0);
    expect(log("config")).toBe(`user = "backup:p w\\"d\\\\x'y:$z"\nhostpubsha256 = "${HOSTKEY}"\n`);
    expect(log("args")).not.toContain("p w");
    expect(log("args").split("\n")).toContain("sftp://files.example.com:22/~/tugra/db/db1/a.gz.part");
    expect(log("stdin")).toBe("data\n");
  });

  it("a key goes into a 0600 file that is gone afterwards, also when curl fails", () => {
    const c = cfg({ password: "", privateKey: KEY });
    expect(run(`echo x | ${sftpPut(c, "db1/a")}`, { CURL_EXIT: "67" }).status).toBe(67);
    expect(log("keycopy")).toBe(`${KEY.replace(/\r/g, "")}\n`);
    expect(log("keymode").trim()).toBe("-rw-------");
    expect(readdirSync(dir).filter((f) => f.startsWith("tugra-sftp-key."))).toEqual([]);
    expect(log("args")).not.toContain("BEGIN");
    // the key file's EXIT trap stays inside the command's subshell: a script's own still runs, once
    expect(run(`trap 'echo own' EXIT; ${sftpPut(c, "db1/a")} </dev/null`).stdout).toBe("own\n");
  });

  it("absolute and relative directories, an IPv6 host and a script variable in a name", () => {
    run(`__d=shop; echo x | ${sftpPut(cfg({ path: "/srv/b", host: "2001:db8::1", port: 2222 }), "db1/$__d.gz")}`);
    expect(log("args")).toContain("sftp://[2001:db8::1]:2222/srv/b/db1/shop.gz.part");
    run(sftpCommit(cfg({ path: "./tugra/" }), "db1/a.gz"));
    expect(log("args")).toContain('-rename "tugra/db1/a.gz.part" "tugra/db1/a.gz"');
    expect(() => sftpPut(cfg({ path: "a/../b" }), "x")).toThrow(/\.\./);
  });

  it("a failed producer removes the partial object and keeps its status", () => {
    const r = run(sftpStore(cfg(), "db1/a.gz", "{ echo half; exit 3; }"));
    expect(r.status).toBe(3);
    expect(log("args")).toContain('-*rm "tugra/db/db1/a.gz.part"');
    expect(log("args")).not.toContain("-rename");
  });

  it("a command can be captured by the script: `$(…)` must not read as arithmetic", () => {
    const r = run(`__l=$(${sftpList(cfg(), "db1")}) || exit 9; printf '%s' "$__l"`, { LISTING: "a.gz" });
    expect({ status: r.status, stdout: r.stdout }).toEqual({ status: 0, stdout: "a.gz" });
  });

  it("size and existence come from the directory listing", () => {
    const LISTING = "-rw-------    1 1000     1000           42 Jan  1 00:00 a.gz\n-rw-------    1 1000     1000            7 Jan  1 00:00 a.gz.part";
    expect(run(sftpSize(cfg(), "db1/a.gz"), { LISTING }).stdout).toBe("42\n");
    expect(run(sftpSize(cfg(), "db1/b.gz"), { LISTING }).status).not.toBe(0);
    expect(run(sftpExists(cfg(), "db1/a.gz"), { LISTING: "a.gz.part\na.gz" }).status).toBe(0);
    expect(run(sftpExists(cfg(), "db1/a.gz"), { LISTING: "a.gz.part" }).status).not.toBe(0);
  });

  it("says so when curl cannot speak SFTP", () => {
    const r = run(sftpRemove(cfg(), ["db1/a"]), { NO_SFTP: " " });
    expect(r.status).toBe(6);
    expect(r.stderr).toContain("cannot speak SFTP");
  });

  it("the host key is read with no credential, and parsed from curl's refusal", () => {
    const s = sftpHostKeyScript("files.example.com", 22);
    expect(s).not.toMatch(/user|-K |--key/);
    expect(s).toContain(`--hostpubsha256 ${"A".repeat(43)}`);
    expect(parseSftpHostKey(`curl: (60) Denied establishing ssh session: mismatch sha256 fingerprint. Remote ${HOSTKEY}= is not equal to ${"A".repeat(43)}`)).toBe(HOSTKEY);
    expect(parseSftpHostKey("curl: (7) Failed to connect")).toBeNull();
  });

  it("a script carrying the credential is marked sensitive, and its secrets are scrubbed", () => {
    expect(commandCarriesSecrets(sftpRemove(cfg(), ["a"]))).toBe(true);
    expect(destinationSecrets({ type: "SFTP", sftp: cfg({ privateKey: KEY }), encryption: { enabled: false, key: "" } })).toEqual(expect.arrayContaining([PASSWORD, "AAAAB3NzaC1yc2EAAAADAQABAAAB"]));
  });
});
