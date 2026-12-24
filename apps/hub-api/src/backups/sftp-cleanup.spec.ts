import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VolumeBackupRunnerService } from "../volume-backups/volume-backup-runner.service";
import { HubBackupRunnerService } from "../hub-backup/hub-backup-runner.service";
import { BackupRunnerService } from "./backup-runner.service";
import type { DestinationSpec, SftpConfig } from "./destination";
import { sftpCommit, sftpPut } from "./sftp-script";

/** A run that was killed or lost leaves no `.part` and, short of SIGKILL, no key file. */
const cfg: SftpConfig = { host: "files.example.com", port: 22, username: "backup", password: "pw", privateKey: "", path: "tugra", hostKey: "h".repeat(43) };
const dest: DestinationSpec = { type: "SFTP", sftp: cfg, encryption: { enabled: false, key: "" } };

const FAKE = `#!/bin/bash
if [ "$1" = "-V" ]; then echo "Protocols: file sftp"; exit 0; fi
printf '%s\\n' "$@" >> "$LOG/args"
cat <&3 >/dev/null
case "$*" in
  *-rename*) exit \${RENAME_EXIT:-0} ;;
  *"-T -"*) if [ -n "\${SIG:-}" ]; then kill -"$SIG" $PPID; sleep 0.3; fi; cat >/dev/null ;;
  *'-*rm'*) ;;
  *) [ -n "\${LIST_EXIT:-}" ] && exit $LIST_EXIT; [ -n "\${LISTING:-}" ] && printf '%s\\n' "$LISTING" ;;
esac
exit 0
`;

describe("SFTP command cleanup", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sftpc-"));
    writeFileSync(join(dir, "curl"), FAKE);
    chmodSync(join(dir, "curl"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (script: string, env: Record<string, string> = {}) =>
    spawnSync("bash", ["-c", `set -e\nset -o pipefail\n${script}`], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: dir, TMPDIR: dir, ...env } });
  const args = () => readFileSync(join(dir, "args"), "utf8");

  it("a failed rename removes the .part and keeps the status", () => {
    expect(run(sftpCommit(cfg, "db1/a.gz"), { RENAME_EXIT: "21", LISTING: "a.gz.part" }).status).toBe(21);
    expect(args()).toContain('-*rm "tugra/db1/a.gz.part"');
  });

  it.each([
    ["the final name exists", { LISTING: "a.gz\na.gz.part" }],
    ["the folder cannot be listed", { LIST_EXIT: "7" }],
  ])("a failed rename leaves the .part when %s", (_n, env) => {
    expect(run(sftpCommit(cfg, "db1/a.gz"), { RENAME_EXIT: "21", ...env }).status).toBe(21);
    expect(args()).not.toContain("-*rm");
  });

  it.each(["TERM", "INT"])("the key file is gone after %s hits the command's subshell", (SIG) => {
    run(`echo x | ${sftpPut({ ...cfg, password: "", privateKey: "-----BEGIN K-----\nAAAA\n-----END K-----" }, "db1/a")}`, { SIG });
    expect(args()).toContain("-T");
    expect(readdirSync(dir).filter((f) => f.startsWith("tugra-sftp-key."))).toEqual([]);
  });
});

/** The hub side: what is sent after a run that ended without a stored object. */
describe("SFTP .part sweep by the runners", () => {
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const sweeps = (send: jest.Mock) => send.mock.calls.map((c) => c[1] as string).filter((s) => s.includes('-*rm "') && !s.includes("-T -"));
  const old = { createdAt: new Date(), status: "FAILED", destinationId: "d1" };
  const table = (rows: Array<Record<string, unknown>>) => ({
    create: jest.fn(async ({ data }) => ({ id: "new", ...data })),
    update: jest.fn(async (_a: { data: Record<string, unknown> }) => ({})),
    updateMany: jest.fn(async () => ({})),
    deleteMany: jest.fn(async () => ({})),
    findFirst: jest.fn(async () => null),
    findUnique: jest.fn(async () => ({ id: "new" })),
    findMany: jest.fn(async ({ where }) => (where.status === "FAILED" ? rows : [])),
  });
  const quiet = { log: jest.fn(async () => {}), fireForEvent: jest.fn(async () => {}), shouldNotifyFailure: jest.fn(async () => false), recover: jest.fn(async () => {}) };

  it("database: after a lost run, and again at the next run while the server was offline; the result stays as recorded", async () => {
    const backup = table([{ ...old, id: "lost-1", filename: "lost.dump.gz", exitCode: null }]);
    const send = jest.fn(async (): Promise<{ exitCode: number; output: string }> => {
      throw new Error("agent disconnected");
    });
    const db = { id: "db1", engine: "REDIS", serverId: "s1", teamId: "t", backupDestinationId: "d1", backupRetention: 7 };
    const runner = new BackupRunnerService({ database: { findUnique: async () => db }, backup } as never, quiet as never, { decrypt: () => "{}" } as never, { sendCommand: send } as never, quiet as never, quiet as never, { isErasing: () => false } as never);
    jest.spyOn(runner, "destinationSpecById").mockResolvedValue(dest);
    jest.spyOn(runner, "toSpec").mockReturnValue({ id: "db1", engine: "REDIS", image: "redis:7", port: 6379, hostPort: null, credentials: { username: "u", password: "p", database: "0" } });
    for (let i = 1; i <= 2; i++) {
      await runner.runBackup("db1");
      await settle();
      expect(sweeps(send as jest.Mock)).toHaveLength(i);
    }
    expect(sweeps(send as jest.Mock)[0]).toContain('-*rm "tugra/db1/lost.dump.gz.part"');
    expect(backup.update.mock.calls.map((c) => c[0].data.status)).toEqual(["FAILED", "FAILED"]);
  });

  it("volume: a killed run's own .part", async () => {
    const volumeBackup = table([{ ...old, id: "v-killed", volumeName: "data", filename: "v.tar.gz", exitCode: -1 }]);
    const send = jest.fn(async () => ({ exitCode: -1, output: "signal: killed" }));
    const app = { id: "app1", serverId: "s1", teamId: "t", name: "a", source: "GIT", volumeBackupDestinationId: "d1" };
    const prisma = { application: { findUnique: async () => app }, volumeBackup, volumeBackupPolicy: { findMany: async () => [] } };
    const runner = new VolumeBackupRunnerService(prisma as never, quiet as never, {} as never, { sendCommand: send } as never, quiet as never, quiet as never);
    jest.spyOn(runner, "destinationSpecById").mockResolvedValue(dest);
    jest.spyOn(runner, "volumesOf").mockResolvedValue([{ name: "data", dockerName: "app1_data" }] as never);
    jest.spyOn(runner, "prune").mockResolvedValue(undefined);
    jest.spyOn(require("../common/app-move-guard"), "findActiveMove").mockResolvedValue(null);
    await runner.runBackup("app1");
    await settle();
    expect(sweeps(send as jest.Mock).join()).toContain('-*rm "tugra/app1/data/v.tar.gz.part"');
  });

  it("hub backup: a timed-out run's own .part", async () => {
    const hubBackup = table([{ ...old, id: "h-killed", filename: "hub.dump.gz.gpg" }]);
    hubBackup.findFirst = jest.fn(async () => null);
    const send = jest.fn(async () => ({ exitCode: -1, output: "signal: killed" }));
    const prisma = { hubBackup, hubBackupConfig: { findUnique: async () => ({ destinationId: "d1", retention: 7 }) }, server: { findFirst: async () => ({ id: "s1", teamId: "t", capabilities: ["backup"] }) } };
    const env: Record<string, string> = { SECRETS_ENCRYPTION_KEY: "k".repeat(64), DATABASE_URL: "postgresql://u:p@postgres:5432/tugra" };
    const runner = new HubBackupRunnerService(prisma as never, quiet as never, { sendCommand: send } as never, quiet as never, { destinationSpecById: async () => dest } as never, { get: (k: string) => env[k] } as never);
    await runner.runBackup();
    await settle();
    expect(sweeps(send as jest.Mock).join()).toContain('-*rm "tugra/hub/hub.dump.gz.gpg.part"');
  });
});
