import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForbiddenException } from "@nestjs/common";
import { AgentDisconnectedException } from "../agent-gateway/agent-offline.exception";
import type { AdoptedCommand } from "../agent-gateway/agent-ws.server";
import { InFlightRegistry } from "../in-flight/in-flight.registry";
import { BACKUP_TIMEOUT_MS, BackupRunnerService } from "./backup-runner.service";
import type { DbEngine } from "../databases/database-script";
import { buildDumpAliveScript, dumpAlive, dumpDbToStdout } from "./backup-script";
import { LeftBackupsService, TRACE_GRACE_MS } from "./left-backups.service";
import { RestoreCommandsService } from "./restore-commands.service";
import { sizeRecordFor } from "./size-fixture";

const DAY = 24 * 3_600_000;
const db = { id: "db1", name: "shop", teamId: "t1", serverId: "s1", engine: "POSTGRES", version: "16", credentials: "enc", backupDestinationId: null, backupRetention: 1 };
type Row = Record<string, unknown> & { id: string; status: string; createdBy: string; createdAt: Date; path: string };

interface Options {
  journal?: boolean;
  online?: boolean;
  ageMs?: number;
  createdBy?: string;
  /** What the agent's journal says about the dump. */
  adopt?: () => Promise<AdoptedCommand>;
  /** What the look for the dump on the server prints. */
  alive?: () => Promise<{ exitCode: number; output: string }>;
}

/** A hub that has just started: one good backup, and one a hub before it left RUNNING. */
function hub(o: Options = {}) {
  const row = (id: string, status: string, ageMs: number, createdBy: string): Row => ({
    id, databaseId: "db1", database: db, status, filename: `${id}.dump.gz`, path: `/etc/tugra/backups/db1/${id}.dump.gz`, destinationId: null, objectKey: null, createdBy, createdAt: new Date(Date.now() - ageMs),
  });
  const rows = [row("good", "SUCCESS", 2 * DAY, "scheduler"), row("left", "RUNNING", o.ageMs ?? 3_600_000, o.createdBy ?? "scheduler")];
  const remove = jest.fn();
  const create = jest.fn();
  const prisma = {
    backup: {
      findMany: jest.fn(async ({ where }: { where: { status: string; databaseId?: string; NOT?: { createdBy: { startsWith: string } } } }) =>
        rows.filter((r) => r.status === where.status && (!where.databaseId || where.databaseId === r.databaseId) && !(where.NOT && r.createdBy.startsWith(where.NOT.createdBy.startsWith))),
      ),
      updateMany: jest.fn(async ({ where, data }: { where: { id: string; status: string }; data: object }) => {
        const hit = rows.filter((r) => r.id === where.id && r.status === where.status);
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
      create,
      delete: remove,
    },
  };
  const sent: string[] = [];
  const sendCommand = jest.fn(async (_s: string, script: string) => {
    sent.push(script);
    if (script.includes("TUGRA_DUMP=")) return (o.alive ?? (async () => ({ exitCode: 0, output: "TUGRA_DUMP=none\n" })))();
    return { exitCode: 0, output: sizeRecordFor(script, 4096) };
  });
  const adoptCommand = jest.fn(async (_s: string, _id: string, _c: unknown, _ms: number) => (o.adopt ?? (async () => ({ kind: "unknown" as const })))());
  const agentWs = { sendCommand, adoptCommand, isOnline: () => o.online ?? true, agentSupports: () => o.journal !== false };
  const registry = new InFlightRegistry();
  const audit = { log: jest.fn(async () => undefined) };
  const fireForEvent = jest.fn(async (..._a: unknown[]) => undefined);
  const alerts = { shouldNotifyFailure: jest.fn(async () => true), recover: jest.fn(async () => false) };
  const commands = new RestoreCommandsService(agentWs as never, registry, audit as never);
  const crypto = { decrypt: () => JSON.stringify({ username: "u", password: "hunter22", database: "d" }) };
  const runner = new BackupRunnerService(prisma as never, audit as never, crypto as never, agentWs as never, { fireForEvent } as never, alerts as never, { isErasing: () => false } as never, registry, commands);
  const closeStale = jest.fn(async () => undefined);
  const svc = new LeftBackupsService(prisma as never, agentWs as never, runner, { closeStale } as never, commands, registry);
  const left = () => rows.find((r) => r.id === "left") as Row;
  /** Whatever happened: no dump was sent, no row was made or removed, and the last good backup is as it was. */
  const nothingLost = () => {
    expect(sent.filter((s) => !s.includes("TUGRA_DUMP=") && (s.includes("pg_dump") || s.includes("rm ")))).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(rows.find((r) => r.id === "good")).toMatchObject({ status: "SUCCESS" });
  };
  return { svc, runner, registry, left, sendCommand, adoptCommand, audit, fireForEvent, alerts, closeStale, nothingLost };
}
const settled = () => new Promise((r) => setImmediate(r));

describe("a backup an earlier hub left RUNNING", () => {
  it("ended well while no hub was there: recorded as a success, with its size, and no stored backup is removed for it", async () => {
    const t = hub({ adopt: async () => ({ kind: "result", exitCode: 0, output: "done", killed: false }) });
    await t.svc.look();
    expect(t.adoptCommand).toHaveBeenCalledWith("s1", "bkp-left", expect.any(Function), expect.any(Number));
    expect(t.left()).toMatchObject({ status: "SUCCESS", sizeBytes: 4096n, exitCode: 0, errorTail: null, completedAt: expect.any(Date) });
    expect(t.fireForEvent).toHaveBeenCalledWith("t1", "backup_success", expect.objectContaining({ dbId: "db1", sizeBytes: "4096" }));
    t.nothingLost(); // the limit is one backup here: the older one goes with the next regular backup, not now
  });

  it("failed while no hub was there: recorded as failed with its reason, without the password, and announced", async () => {
    const t = hub({ adopt: async () => ({ kind: "result", exitCode: 1, output: "no space left, hunter22", killed: false }) });
    await t.svc.look();
    expect(t.left()).toMatchObject({ status: "FAILED", exitCode: 1, errorTail: expect.stringContaining("no space left") });
    expect(t.left().errorTail).not.toContain("hunter22");
    expect(t.fireForEvent).toHaveBeenCalledWith("t1", "backup_failed", expect.objectContaining({ dbId: "db1" }));
    t.nothingLost();
  });

  it("still runs: it stays RUNNING, is listed as running work, is asked about once, and gets its outcome when it ends", async () => {
    let end!: (r: AdoptedCommand) => void;
    const t = hub({ ageMs: 3 * DAY, adopt: () => new Promise((r) => (end = r)) });
    const look = t.svc.look();
    await settled();
    await t.svc.look();
    expect(t.adoptCommand).toHaveBeenCalledTimes(1);
    expect(t.left().status).toBe("RUNNING");
    expect(t.registry.snapshot()).toEqual([expect.objectContaining({ kind: "backup", id: "db1", serverIds: ["s1"] })]);
    end({ kind: "result", exitCode: 0, output: "", killed: false });
    await look;
    expect(t.left().status).toBe("SUCCESS");
    expect(t.registry.snapshot()).toEqual([]);
    t.nothingLost();
  });

  it("was cut off by a restart of the agent: recorded as failed", async () => {
    const t = hub({ adopt: async () => ({ kind: "interrupted", output: "" }) });
    await t.svc.look();
    expect(t.left()).toMatchObject({ status: "FAILED", errorTail: expect.stringContaining("the agent restarted") });
    t.nothingLost();
  });

  it.each([
    ["the server is away", { online: false }],
    ["the agent does not answer", { adopt: async () => ({ kind: "no_reply" }) }],
    ["the connection drops again", { adopt: async () => Promise.reject(new AgentDisconnectedException()) }],
    ["an agent without a journal still runs the dump", { journal: false, ageMs: 5 * DAY, alive: async () => ({ exitCode: 0, output: "TUGRA_DUMP=running\n" }) }],
    ["the journal does not know it but the dump runs", { alive: async () => ({ exitCode: 0, output: "TUGRA_DUMP=running\n" }) }],
    ["the agent restarted, but the reader still runs in the database's container", { adopt: async () => ({ kind: "interrupted", output: "" }), alive: async () => ({ exitCode: 0, output: "TUGRA_DUMP=running\n" }) }],
    ["its script was stopped, but the reader still runs", { adopt: async () => ({ kind: "result", exitCode: -1, output: "", killed: true }), alive: async () => ({ exitCode: 0, output: "TUGRA_DUMP=running\n" }) }],
    ["the agent restarted and Docker does not answer yet", { adopt: async () => ({ kind: "interrupted", output: "" }), alive: async () => ({ exitCode: 1, output: "" }) }],
    ["the look for the dump fails", { journal: false, alive: async () => ({ exitCode: 1, output: "" }) }],
    ["the look for the dump says nothing", { journal: false, alive: async () => ({ exitCode: 0, output: "" }) }],
    ["no trace yet, but it was started moments ago", { journal: false, ageMs: TRACE_GRACE_MS - 60_000 }],
  ] as [string, Options][])("nobody can say yet (%s): nothing is recorded", async (_name, o) => {
    const t = hub(o);
    await t.svc.look();
    expect(t.left().status).toBe("RUNNING");
    expect(t.fireForEvent).not.toHaveBeenCalled();
    t.nothingLost();
  });

  it.each([[true], [false]])("no record of it and no such dump on the server (journal: %s): recorded as failed", async (journal) => {
    const t = hub({ journal });
    await t.svc.look();
    expect(t.left()).toMatchObject({ status: "FAILED", exitCode: null, errorTail: expect.stringContaining("nobody can say how it ended") });
    t.nothingLost();
  });

  it("the server refuses the question: the row waits until no dump can still run", async () => {
    const refuse = async () => Promise.reject(new ForbiddenException("not granted"));
    const t = hub({ journal: false, alive: refuse });
    await t.svc.look();
    expect(t.left().status).toBe("RUNNING");
    const old = hub({ journal: false, alive: refuse, ageMs: BACKUP_TIMEOUT_MS + DAY });
    await old.svc.look();
    expect(old.left().status).toBe("FAILED");
  });

  it("the agent restarted and refuses the question: failed, since it refuses a new dump as well", async () => {
    const t = hub({ adopt: async () => ({ kind: "interrupted", output: "" }), alive: async () => Promise.reject(new ForbiddenException("not granted")) });
    await t.svc.look();
    expect(t.left()).toMatchObject({ status: "FAILED", errorTail: expect.stringContaining("the agent restarted") });
  });

  it("the server never came back: closed once its agent could not say anything any more", async () => {
    const t = hub({ online: false, ageMs: BACKUP_TIMEOUT_MS + 6 * DAY });
    await t.svc.look();
    expect(t.left().status).toBe("RUNNING");
    const old = hub({ online: false, ageMs: BACKUP_TIMEOUT_MS + 8 * DAY });
    await old.svc.look();
    expect(old.left()).toMatchObject({ status: "FAILED", errorTail: expect.stringContaining("did not come back") });
    expect(old.sendCommand).not.toHaveBeenCalled();
    old.nothingLost();
  });

  it("leaves a migration's safety copy to the service that follows it", async () => {
    const t = hub({ createdBy: "migration-snapshot:run1" });
    await t.svc.look();
    expect(t.adoptCommand).not.toHaveBeenCalled();
    expect(t.left().status).toBe("RUNNING");
  });

  it("does not touch a backup this hub runs", async () => {
    const t = hub();
    jest.spyOn(t.runner, "owns").mockReturnValue(true);
    await t.svc.look();
    expect(t.adoptCommand).not.toHaveBeenCalled();
    expect(await t.svc.stillOut("db1")).toBeNull();
    expect(t.left().status).toBe("RUNNING");
  });

  it("closes old base backups too: they hold the same change", async () => {
    const t = hub();
    await t.svc.look();
    expect(t.closeStale).toHaveBeenCalledWith();
  });
});

describe("the backup a scheduled run has to wait for", () => {
  it("is one that may still run on a server that is there", async () => {
    expect(await hub().svc.stillOut("db1")).toBe("left");
    expect(await hub().svc.stillOut("db2")).toBeNull();
    expect(await hub({ online: false }).svc.stillOut("db1")).toBeNull(); // the run fails at once, and says so
  });
  it("is none when the server refuses the question: it refuses the new dump as well, and that is reported", async () => {
    const t = hub({ journal: false, alive: async () => Promise.reject(new ForbiddenException("not granted")) });
    await t.svc.look();
    expect(await t.svc.stillOut("db1")).toBeNull();
  });
});

describe("the look for a running dump", () => {
  const ns = `left_${process.pid}`;
  let bin: string;
  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "docker-"));
    docker();
  });
  afterEach(() => rmSync(bin, { recursive: true, force: true }));
  /** A docker that lists `top` as the processes of the database's container (null: it cannot), and says whether that container runs. */
  const docker = (o: { up?: boolean; top?: string | null; running?: boolean } = {}) =>
    writeFileSync(
      join(bin, "docker"),
      [
        "#!/usr/bin/env bash",
        `case "$1" in`,
        `  version) exit ${o.up === false ? 1 : 0};;`,
        `  top) [ "$2" = tugra_db_db1 ] || exit 1; ${o.top === null ? "exit 1" : `printf '%s\n' 'UID PID CMD' '${o.top ?? "postgres 1 postgres"}'`};;`,
        `  inspect) echo ${o.running === true};;`,
        "  *) exit 9;;",
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
  const look = (file: string, engine: DbEngine = "POSTGRES") =>
    dumpAlive(
      execFileSync("bash", ["-c", buildDumpAliveScript(ns, file, { container: "tugra_db_db1", engine })], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }),
    );

  it("finds nothing without a trace, and nothing when the script of the trace is gone", () => {
    expect(look("a.gz")).toBe(false);
    const f = `/tmp/tugra-xfer.${ns}.b.gz.999999999.progress`;
    writeFileSync(f, "");
    try {
      expect(look("b.gz")).toBe(false);
    } finally {
      rmSync(f, { force: true });
    }
  });

  it("finds the script that still runs", async () => {
    const script = `/tmp/tugra-cmd-${ns}.sh`;
    writeFileSync(script, `: > /tmp/tugra-xfer.${ns}.c.gz.$$.progress\necho up\nread -r _\n`);
    const run = spawn("bash", [script], { stdio: ["pipe", "pipe", "ignore"] });
    try {
      await new Promise((r) => run.stdout.once("data", r));
      expect(look("c.gz")).toBe(existsSync("/proc/self/cmdline")); // the agent is Linux; a Mac has no /proc to ask
    } finally {
      run.kill("SIGKILL");
      rmSync(script, { force: true });
      rmSync(`/tmp/tugra-xfer.${ns}.c.gz.${run.pid}.progress`, { force: true });
    }
  });

  it.each([
    ["POSTGRES", "root 9 pg_dump -Fc -Z0 --no-owner --no-acl -U u d"],
    ["MYSQL", "root 9 mysqldump --single-transaction --quick -uu d"],
    ["MARIADB", "root 9 mariadb-dump --single-transaction --quick -uu d"],
    ["MONGO", "root 9 mongodump --config /tmp/x --username u --archive"],
    ["REDIS", "root 9 redis-cli --no-auth-warning SAVE"],
    ["DRAGONFLY", "root 9 redis-cli --no-auth-warning SAVE RDB tugra_backup"],
    ["CLICKHOUSE", "root 9 clickhouse-client --query BACKUP DATABASE d TO File(x)"],
  ] as [DbEngine, string][])("finds the reader that outlived its script in the container of a %s database", (engine, top) => {
    docker({ top });
    expect(look("d.gz", engine)).toBe(true);
    docker();
    expect(look("d.gz", engine)).toBe(false);
  });

  it("a database that is stopped or gone has no reader; one that runs but cannot be listed, or a Docker that is away, says nothing", () => {
    docker({ top: null, running: false });
    expect(look("e.gz")).toBe(false);
    docker({ top: null, running: true });
    expect(() => look("e.gz")).toThrow();
    docker({ up: false });
    expect(() => look("e.gz")).toThrow();
  });

  it("knows the readers the dump commands start", () => {
    for (const engine of ["POSTGRES", "MYSQL", "MARIADB", "MONGO", "REDIS", "KEYDB", "DRAGONFLY", "CLICKHOUSE"] as DbEngine[]) {
      const pattern = /grep -qE -e '([^']+)'/.exec(buildDumpAliveScript(ns, "f", { container: "c", engine }))?.[1];
      expect(dumpDbToStdout(engine, "c", { username: "u", password: "p", database: "d" }, { own: true })).toMatch(new RegExp(pattern!));
    }
  });

  it("an answer that is cut or empty says nothing", () => {
    expect(dumpAlive("")).toBeNull();
    expect(dumpAlive("TUGRA_DUMP=run")).toBeNull();
  });
});
