import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SftpConfig } from "./destination";
import { sweepSftpParts, type FailedRun } from "./sftp-parts";
import { parseSftpSwept, sftpSweepScript } from "./sftp-script";

const cfg: SftpConfig = { host: "files.example.com", port: 22, username: "backup", password: "pw", privateKey: "", path: "tugra", hostKey: "h".repeat(43) };

const FAKE = `#!/bin/bash
if [ "$1" = "-V" ]; then echo "Protocols: file sftp"; exit 0; fi
printf '%s\\n' "$@" >> "$LOG/args"
cat <&3 >/dev/null
for url in "$@"; do :; done
case "$*" in
  *'-*rm'*) exit \${RM_EXIT:-0} ;;
  *".d/") printf '%s\\n' . .. other.dump.gz.part globals.sql.gz 'x;y.part' ;;
  *) [ -n "\${LIST_EXIT:-}" ] && exit $LIST_EXIT; printf '%s\\n' "\${TOP:-}" ;;
esac
exit 0
`;

describe("SFTP sweep script (real bash)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sftps-"));
    writeFileSync(join(dir, "curl"), FAKE);
    chmodSync(join(dir, "curl"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  // from a file, as the agent runs it: the script's text must not be in any process's arguments
  const run = (script: string, env: Record<string, string> = {}) => {
    writeFileSync(join(dir, "s.sh"), script);
    return spawnSync("bash", [join(dir, "s.sh")], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: dir, TMPDIR: dir, ...env } });
  };
  const args = () => readFileSync(join(dir, "args"), "utf8");
  const runs = [
    { key: "db1/a-1.dump.gz", extra: ["db1/a-1.dump.gz.manifest"], sidecars: true },
    { key: "db1/a-2.dump.gz", sidecars: true },
  ];

  it("removes exactly the runs' own .part files, the cluster's included", () => {
    const r = run(sftpSweepScript(cfg, runs), { TOP: "a-1.dump.gz\na-1.dump.gz.d" });
    expect({ status: r.status, swept: parseSftpSwept(r.stdout) }).toEqual({ status: 0, swept: [0, 1] });
    expect(args().split("\n").filter((a) => a.startsWith("-*rm"))).toEqual([
      '-*rm "tugra/db1/a-1.dump.gz.part"',
      '-*rm "tugra/db1/a-1.dump.gz.manifest.part"',
      '-*rm "tugra/db1/a-2.dump.gz.part"',
      '-*rm "tugra/db1/a-1.dump.gz.d/other.dump.gz.part"',
    ]);
  });

  it("leaves a run alone while a process still names its file", () => {
    const live = spawn("bash", ["-c", "sleep 30; :", "sftp://h/~/tugra/db1/a-1.dump.gz.part"], { stdio: "ignore", detached: true });
    try {
      spawnSync("sleep", ["0.3"]);
      const r = run(sftpSweepScript(cfg, runs), { TOP: "a-1.dump.gz.d" });
      expect(parseSftpSwept(r.stdout)).toEqual([1]);
      expect(args()).not.toContain("a-1");
    } finally {
      process.kill(-live.pid!, "SIGKILL");
    }
  });

  it.each([
    ["the server cannot be reached", { RM_EXIT: "7" }, 7],
    ["a folder cannot be listed for another reason than absence", { LIST_EXIT: "28" }, 28],
  ])("reports nothing swept when %s", (_n, env, status) => {
    const r = run(sftpSweepScript(cfg, runs), env);
    expect({ status: r.status, swept: parseSftpSwept(r.stdout) }).toEqual({ status, swept: [] });
  });

  it("a folder that is not there is nothing to clean", () => {
    expect(parseSftpSwept(run(sftpSweepScript(cfg, runs), { LIST_EXIT: "9" }).stdout)).toEqual([0, 1]);
  });
});

describe("sweepSftpParts", () => {
  const row = (id: string, over: Partial<FailedRun> = {}): FailedRun => ({ id, destinationId: "d", createdAt: new Date(), exitCode: 1, key: `db1/${id}`, ...over });
  const spec = async () => ({ type: "SFTP" as const, sftp: cfg, encryption: { enabled: false, key: "" } });

  it("sweeps a run that certainly ended once; one with no result again, until it is older than a run can be", async () => {
    const send = jest.fn(async () => ({ exitCode: 0, output: "TUGRA_PARTS_SWEPT 0 1 2\n" }));
    const rows = [row("done"), row("lost", { exitCode: null }), row("ancient", { exitCode: null, createdAt: new Date(0) })];
    const ctx = { agentWs: { sendCommand: send }, serverId: "s", spec, maxRunMs: 1000 };
    await sweepSftpParts(ctx, async () => rows);
    send.mockResolvedValue({ exitCode: 0, output: "TUGRA_PARTS_SWEPT 0\n" });
    await sweepSftpParts(ctx, async () => rows);
    const second = (send.mock.calls[1] as unknown as string[])[1];
    expect(second).toContain("db1/lost.part");
    expect(second).not.toMatch(/db1\/(done|ancient)\.part/);
  });

  it("sends nothing for S3 or LOCAL, and swallows every failure", async () => {
    const send = jest.fn(async () => {
      throw new Error("offline");
    });
    const ctx = { agentWs: { sendCommand: send }, serverId: "s", spec, maxRunMs: 1000 };
    await sweepSftpParts({ ...ctx, spec: async () => ({ type: "LOCAL" as const, encryption: { enabled: false, key: "" } }) }, async () => [row("l")]);
    expect(send).not.toHaveBeenCalled();
    await expect(sweepSftpParts(ctx, async () => [row("o")])).resolves.toBeUndefined();
    await expect(sweepSftpParts(ctx, async () => Promise.reject(new Error("db")))).resolves.toBeUndefined();
  });
});
