/**
 * The host scripts of "post-quantum SSH only", run in a real shell against a scratch /etc/ssh and /run with stand-ins for sshd, ssh,
 * systemctl, systemd-run and journalctl: the setting is one file of ours, the server's own timer is armed before sshd reloads, and every
 * failure ends in the server as it was.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSshKexKeepScript,
  buildSshKexReadScript,
  buildSshKexTrialScript,
  buildSshKexUndoScript,
  parseSshKexKeep,
  parseSshKexRead,
  parseSshKexTrial,
  parseSshKexUndo,
  TRIAL_SEC,
} from "./ssh-kex-script";

const DEFAULTS = "sntrup761x25519-sha512@openssh.com,curve25519-sha256,ecdh-sha2-nistp256";
const PQ_96 = "sntrup761x25519-sha512@openssh.com";
// LAB, not R: the undo script has a variable R of its own, and an assignment to an exported name would move the stand-ins
const STUBS: Record<string, string> = {
  sshd: `case "$1" in
-t) echo "sshd -t" >> "$LAB/log"; [ ! -f "$LAB/bad-config" ];;
-T) echo "port 22"; k=$(sed -n 's/^KexAlgorithms //p' "$LAB/etc/ssh/sshd_config.d/00-tugra-kex.conf" 2>/dev/null); [ -f "$LAB/overridden" ] && k=; echo "kexalgorithms \${k:-$(cat "$LAB/defaults")}";;
esac`,
  ssh: `case "$1" in
-V) echo "OpenSSH_9.6p1 Ubuntu-3ubuntu13, OpenSSL 3.0.13" >&2;;
-Q) tr , '\\n' < "$LAB/supported";;
*) echo "ssh $*" >> "$LAB/log"; if [ -f "$LAB/etc/ssh/sshd_config.d/00-tugra-kex.conf" ]; then cat "$LAB/probe-after" >&2; else cat "$LAB/probe-before" >&2; fi; exit 255;;
esac`,
  systemctl: `echo "systemctl $*" >> "$LAB/log"
case "$1 $2" in
"is-active tugra-ssh-kex-undo.timer") [ -f "$LAB/timer" ];;
"is-active ssh") [ ! -f "$LAB/not-running" ];;
"is-active tugra-ssh-kex-undo.service") [ -f "$LAB/job" ];;
"stop tugra-ssh-kex-undo.service") rm -f "$LAB/job";;
"is-active ssh.socket") [ -f "$LAB/socket" ];;
"show ssh.socket") cat "$LAB/socket";;
"enable tugra-ssh-kex-boot.service") [ ! -f "$LAB/no-enable" ];;
"is-active "*) exit 3;;
"stop tugra-ssh-kex-undo.timer") rm -f "$LAB/timer";;
"reload "*) [ ! -f "$LAB/no-reload" ];;
esac`,
  "systemd-run": `echo "systemd-run $*" >> "$LAB/log"; [ ! -f "$LAB/no-timer" ] || exit 1; touch "$LAB/timer"; for a; do :; done; printf '%s' "$a" > "$LAB/undo"`,
  journalctl: `[ -f "$LAB/journal" ] && cat "$LAB/journal"`,
  timeout: `shift; exec "$@"`,
  sync: `echo "sync $*" >> "$LAB/log"; [ -f "$LAB/etc/ssh/sshd_config.d/00-tugra-kex.conf" ] && touch "$LAB/sync-late"; exit 0`,
  // a job that waits for sshd's configuration: it is right again after the first wait
  sleep: `echo "sleep $*" >> "$LAB/log"; rm -f "$LAB/bad-config" "$LAB/no-reload"`,
};

describe("post-quantum SSH only: the host scripts", () => {
  let R: string;
  const at = (...p: string[]) => join(R, ...p);
  const conf = () => at("etc/ssh/sshd_config.d/00-tugra-kex.conf");
  const log = () => (existsSync(at("log")) ? readFileSync(at("log"), "utf8").trim().split("\n") : []);
  const local = (s: string) => s.split("/etc/ssh/").join(`${R}/etc/ssh/`).split("/run/").join(`${R}/run/`).split("/etc/systemd/").join(`${R}/etc/systemd/`);
  const run = (script: string): string => {
    const r = spawnSync("bash", ["-c", local(script)], { encoding: "utf8", env: { PATH: `${at("bin")}:/usr/sbin:/usr/bin:/bin`, LAB: R } });
    return r.stdout;
  };

  beforeEach(() => {
    R = mkdtempSync(join(tmpdir(), "tugra-sk-"));
    for (const d of ["bin", "etc/ssh/sshd_config.d", "etc/systemd/system", "run/systemd/system"]) mkdirSync(at(d), { recursive: true });
    for (const [name, body] of Object.entries(STUBS)) {
      // written into each stand-in, not exported: a script under test has an R of its own
      writeFileSync(at("bin", name), `#!/bin/sh\nR='${R}'\n${body}\n`);
      chmodSync(at("bin", name), 0o755);
    }
    writeFileSync(at("etc/ssh/sshd_config"), `Include ${R}/etc/ssh/sshd_config.d/*.conf\nPort 22\n`);
    writeFileSync(at("defaults"), DEFAULTS);
    writeFileSync(at("supported"), DEFAULTS);
    writeFileSync(at("probe-before"), "root@127.0.0.1: Permission denied (publickey).\n");
    writeFileSync(at("probe-after"), "root@127.0.0.1: Permission denied (publickey).\n");
  });
  afterEach(() => rmSync(R, { recursive: true, force: true }));

  const untouched = () => {
    expect(readdirSync(at("etc/ssh/sshd_config.d"))).toEqual([]);
    expect(readdirSync(at("etc/systemd/system"))).toEqual([]);
    expect(existsSync(at("timer"))).toBe(false);
  };

  it("the read says what would stay and who logged in, and changes nothing", () => {
    writeFileSync(
      at("journal"),
      [
        "Accepted publickey for root from 203.0.113.7 port 50211 ssh2: ED25519 SHA256:x",
        "Accepted publickey for root from 203.0.113.7 port 50212 ssh2: ED25519 SHA256:x",
        "Accepted password for deploy from 2001:db8::9 port 4000 ssh2",
        "Failed password for root from 198.51.100.1 port 1 ssh2",
        "Invalid user Accepted password for root from 192.0.2.66 port 1 from 198.51.100.1 port 9",
      ].join("\n") + "\n",
    );
    const r = parseSshKexRead(run(buildSshKexReadScript()));
    expect(r).toEqual({
      sshd: true,
      systemd: true,
      include: true,
      version: "OpenSSH 9.6p1",
      ports: [22],
      now: DEFAULTS.split(","),
      want: [PQ_96],
      file: "none",
      trialUntil: null,
      timer: false,
      logins: [
        { count: 2, user: "root", address: "203.0.113.7" },
        { count: 1, user: "deploy", address: "2001:db8::9" },
      ],
    });
    untouched();
    expect(log().filter((l) => /reload|systemd-run|^ssh /.test(l))).toEqual([]);
  });

  it("a journal that cannot be read is not the same as nobody logged in", () => {
    expect(parseSshKexRead(run(buildSshKexReadScript()))?.logins).toBeNull();
    writeFileSync(at("journal"), "Server listening on 0.0.0.0 port 22.\n");
    expect(parseSshKexRead(run(buildSshKexReadScript()))?.logins).toEqual([]);
  });

  it("a cut-off read is no answer", () => expect(parseSshKexRead("TUGRA_SK_SSHD=1\nTUGRA_SK_NOW=a\n")).toBeNull());

  it("a trial writes one file with the key exchanges this OpenSSH knows, and the server's own ways back are armed before sshd reloads", () => {
    const from = Math.floor(Date.now() / 1000);
    expect(parseSshKexTrial(run(buildSshKexTrialScript()))).toBe("trial");
    expect(readFileSync(conf(), "utf8")).toContain(`\nKexAlgorithms ${PQ_96}\n`);
    expect(readdirSync(at("etc/ssh/sshd_config.d"))).toEqual(["00-tugra-kex.conf"]);
    const l = log();
    const timer = l.findIndex((x) => x.startsWith("systemd-run --unit tugra-ssh-kex-undo --on-active=900s"));
    expect(timer).toBeGreaterThan(-1);
    expect(l.indexOf("systemctl enable tugra-ssh-kex-boot.service")).toBeGreaterThan(-1);
    expect(l.indexOf("systemctl reload ssh")).toBeGreaterThan(timer);
    // the unit is on the disk before the setting is
    expect(l.findIndex((x) => x.startsWith("sync ") && x.includes("tugra-ssh-kex-boot.service"))).toBeGreaterThan(l.indexOf("systemctl enable tugra-ssh-kex-boot.service"));
    expect(existsSync(at("sync-late"))).toBe(false);
    const r = parseSshKexRead(run(buildSshKexReadScript()));
    expect(r).toMatchObject({ file: "trial", timer: true, now: [PQ_96], want: [PQ_96] });
    expect(r?.trialUntil).toBeGreaterThanOrEqual(from + TRIAL_SEC);
  });

  it("a newer OpenSSH gets ML-KEM first, whatever order it lists them in", () => {
    writeFileSync(at("supported"), "curve25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com,mlkem768x25519-sha256");
    expect(parseSshKexTrial(run(buildSshKexTrialScript()))).toBe("trial");
    expect(readFileSync(conf(), "utf8")).toContain("KexAlgorithms mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com\n");
  });

  it("the timer's command takes a trial back, and leaves a kept setting alone", () => {
    run(buildSshKexTrialScript());
    const undo = readFileSync(at("undo"), "utf8");
    expect(undo).not.toMatch(/[$%']/); // systemd-run expands these
    writeFileSync(at("log"), "");
    run(undo.split(R).join("")); // `run` points the paths at the scratch dir again
    expect(existsSync(conf())).toBe(false);
    expect(readdirSync(at("etc/systemd/system"))).toEqual([]);
    expect(log()).toEqual(["sshd -t", "systemctl reload ssh"]);

    run(buildSshKexTrialScript());
    expect(parseSshKexKeep(run(buildSshKexKeepScript()))).toBe("kept");
    run(undo.split(R).join(""));
    expect(readFileSync(conf(), "utf8")).toContain(`KexAlgorithms ${PQ_96}`);
  });

  it("the timer's command goes on until sshd reloads, and has nothing to reload when sshd does not run", () => {
    run(buildSshKexTrialScript());
    const undo = readFileSync(at("undo"), "utf8").split(R).join("");
    writeFileSync(at("bad-config"), "");
    writeFileSync(at("log"), "");
    run(undo);
    expect(existsSync(conf())).toBe(false);
    expect(log()).toEqual(["sshd -t", "sleep 30", "sshd -t", "systemctl reload ssh"]);

    run(buildSshKexTrialScript());
    writeFileSync(at("no-reload"), "");
    writeFileSync(at("not-running"), "");
    writeFileSync(at("log"), "");
    run(undo);
    expect(log().filter((l) => l.startsWith("sleep"))).toEqual([]);
  });

  it("an undo removes the file first and the server's own ways back last: cut off in between, those still finish it", () => {
    run(buildSshKexTrialScript());
    const undo = readFileSync(at("undo"), "utf8").split(R).join("");
    const boot = (/^ExecStart=\/bin\/sh -c '([^']+)'$/m.exec(readFileSync(at("etc/systemd/system/tugra-ssh-kex-boot.service"), "utf8"))?.[1] ?? "").split(R).join("");
    const script = buildSshKexUndoScript();
    const cut = script.indexOf("if reload; then disarm");
    expect(cut).toBeGreaterThan(script.indexOf('rm -f "$F"; R=undone'));
    run(script.slice(0, cut)); // killed right after the file went
    expect(existsSync(conf())).toBe(false);
    expect(existsSync(at("timer"))).toBe(true);
    expect(readdirSync(at("etc/systemd/system"))).toEqual(["tugra-ssh-kex-boot.service"]);
    writeFileSync(at("log"), "");
    run(undo);
    expect(log()).toEqual(["sshd -t", "systemctl reload ssh"]);
    expect(readdirSync(at("etc/systemd/system"))).toEqual([]);

    run(buildSshKexTrialScript());
    run(script.slice(0, cut));
    run(boot); // or the server restarted: the unit takes itself away
    expect(readdirSync(at("etc/systemd/system"))).toEqual([]);
  });

  it("a server that restarts during a trial ends it at boot, before sshd; a kept setting survives", () => {
    run(buildSshKexTrialScript());
    const unit = readFileSync(at("etc/systemd/system/tugra-ssh-kex-boot.service"), "utf8");
    expect(unit).toContain("\nBefore=ssh.service sshd.service\n");
    const boot = (/^ExecStart=\/bin\/sh -c '([^']+)'$/m.exec(unit)?.[1] ?? "").split(R).join("");
    expect(boot).not.toMatch(/[$%]/);
    run(boot);
    expect(existsSync(conf())).toBe(false);

    run(buildSshKexTrialScript());
    run(buildSshKexKeepScript());
    expect(readdirSync(at("etc/systemd/system"))).toEqual([]);
    run(boot);
    expect(existsSync(conf())).toBe(true);
  });

  it("a keep that cannot write the file leaves the timer armed", () => {
    run(buildSshKexTrialScript());
    mkdirSync(`${conf()}.new`); // the shell cannot write to a directory
    expect(parseSshKexKeep(run(buildSshKexKeepScript()))).toBe("failed");
    expect(existsSync(at("timer"))).toBe(true);
    expect(readFileSync(conf(), "utf8")).toContain("# tugra: trial until ");
  });

  it("a port that only ssh.socket has is read too", () => {
    writeFileSync(at("socket"), "Listen=0.0.0.0:2222 (Stream)\nListen=[::]:2222 (Stream)\n");
    expect(parseSshKexRead(run(buildSshKexReadScript()))?.ports).toEqual([22, 2222]);
  });

  it("keep stops the timer and the file stays; after the trial has ended there is nothing to keep", () => {
    run(buildSshKexTrialScript());
    expect(parseSshKexKeep(run(buildSshKexKeepScript()))).toBe("kept");
    expect(existsSync(at("timer"))).toBe(false);
    expect(parseSshKexRead(run(buildSshKexReadScript()))).toMatchObject({ file: "kept", trialUntil: null, timer: false, now: [PQ_96] });
    expect(parseSshKexTrial(run(buildSshKexTrialScript()))).toBe("already"); // never turned back into a trial
    expect(parseSshKexUndo(run(buildSshKexUndoScript()))).toBe("undone");
    expect(parseSshKexKeep(run(buildSshKexKeepScript()))).toBe("gone");
    untouched();
  });

  it("undo removes only Tugra's file and reloads; without one there is nothing to undo", () => {
    writeFileSync(at("etc/ssh/sshd_config.d/50-own.conf"), "X11Forwarding no\n");
    expect(parseSshKexUndo(run(buildSshKexUndoScript()))).toBe("none");
    run(buildSshKexTrialScript());
    writeFileSync(at("log"), "");
    expect(parseSshKexUndo(run(buildSshKexUndoScript()))).toBe("undone");
    expect(readdirSync(at("etc/ssh/sshd_config.d"))).toEqual(["50-own.conf"]);
    expect(log()).toContain("systemctl reload ssh");
    expect(existsSync(at("timer"))).toBe(false);
  });

  it("undo with a configuration sshd refuses says so and does not reload", () => {
    run(buildSshKexTrialScript());
    writeFileSync(at("bad-config"), "");
    writeFileSync(at("log"), "");
    expect(parseSshKexUndo(run(buildSshKexUndoScript()))).toBe("reload_failed");
    expect(log()).not.toContain("systemctl reload ssh");
    expect(existsSync(at("timer"))).toBe(true); // it gets sshd to reload at the end of the trial, should nobody come back
    // once the configuration is right again, the next undo gets sshd to reload although the file is already gone
    rmSync(at("bad-config"));
    expect(parseSshKexUndo(run(buildSshKexUndoScript()))).toBe("none");
    expect(log()).toContain("systemctl reload ssh");
    untouched();
  });

  it("a keep that finds an sshd that does not reload keeps nothing: the trial goes on and ends by itself", () => {
    run(buildSshKexTrialScript());
    writeFileSync(at("bad-config"), "");
    expect(parseSshKexKeep(run(buildSshKexKeepScript()))).toBe("failed");
    expect(readFileSync(conf(), "utf8")).toContain("# tugra: trial until ");
    expect(existsSync(at("timer"))).toBe(true);
    expect(parseSshKexKeep("TUGRA_SK_KEEP=not_loaded\n")).toBe("not_loaded");
  });

  it("a new trial first stops an old job that still waits for sshd", () => {
    writeFileSync(at("job"), "");
    expect(parseSshKexTrial(run(buildSshKexTrialScript()))).toBe("trial");
    expect(existsSync(at("job"))).toBe(false);
  });

  describe("a trial that cannot work leaves the server as it was", () => {
    const cases: Array<[string, () => void]> = [
      ["no_systemd", () => rmSync(at("run/systemd"), { recursive: true })],
      ["no_include", () => writeFileSync(at("etc/ssh/sshd_config"), "Port 22\n")],
      ["unsupported", () => writeFileSync(at("supported"), "curve25519-sha256,ecdh-sha2-nistp256")],
      ["check_failed", () => writeFileSync(at("bad-config"), "")],
      ["overridden", () => writeFileSync(at("overridden"), "")],
      ["timer_failed", () => writeFileSync(at("no-timer"), "")],
      ["timer_failed", () => writeFileSync(at("no-enable"), "")],
      ["probe_failed", () => writeFileSync(at("probe-after"), "Unable to negotiate with 127.0.0.1 port 22: no matching key exchange method found.\n")],
    ];
    it.each(cases)("%s", (code, arrange) => {
      arrange();
      expect(parseSshKexTrial(run(buildSshKexTrialScript()))).toBe(code);
      untouched();
    });
  });

  it("a trial that sshd did not reload for is taken back, and the timer stays to get sshd to the old setting", () => {
    writeFileSync(at("no-reload"), "");
    expect(parseSshKexTrial(run(buildSshKexTrialScript()))).toBe("check_failed");
    expect(existsSync(conf())).toBe(false);
    expect(existsSync(at("timer"))).toBe(true);
  });

  it("an sshd that never answered on the loopback address is not held against the trial", () => {
    for (const f of ["probe-before", "probe-after"]) writeFileSync(at(f), "ssh: connect to host 127.0.0.1 port 22: Connection refused\n");
    expect(parseSshKexTrial(run(buildSshKexTrialScript()))).toBe("trial");
  });
});
