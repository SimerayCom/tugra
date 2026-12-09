import { spawnSync } from "node:child_process";
import { buildDumpUploadScript } from "../backups/backup-script";
import { MinioLab, haveMinio } from "../backups/testing/minio-real-lab";
import { ProjectMoveRunnerService, StepError } from "./project-move-runner.service";
import { planProjectMove, type PlanApp, type PlanDb, type PlanInput } from "./project-move-plan";
import { classifyStorageFailure, isRetryableStorageFailure } from "./storage-failure";

/**
 * Rows 28, 29, 34 and 35 of the project-move matrix against a REAL S3 server: a throwaway MinIO container (backups/testing/minio-real-lab.ts),
 * the real `mc` the scripts call, the hub's own upload script run by real bash, and the move runner's own access check and backup/retry loop.
 * Only the hub's database/agent services around them are stubs: the agent's `sendCommand` runs the command in a real shell on this machine.
 */
const FILE = "t.sql.gz";

(haveMinio() ? describe : describe.skip)("storage rows against a real MinIO", () => {
  const lab = new MinioLab();
  beforeAll(() => lab.start(), 180_000);
  afterAll(() => lab.stop(), 60_000);

  /** The backup upload of a "dump" that writes `chunks` MB over `chunks * pause` seconds (incompressible), as the hub's own script does it. */
  const uploadScript = (db: string, chunks: number, pause: number, dest = lab.dest()) =>
    buildDumpUploadScript(`bash -c 'i=0; while [ $i -lt ${chunks} ]; do head -c 1000000 /dev/urandom; i=$((i+1)); sleep ${pause}; done'`, db, FILE, dest, null, { stallSec: 12, pollSec: 1 });

  // ───────── the runner, with the hub's own services stubbed around it ─────────
  const runnerFor = (o: { dests: Array<{ id: string; type: string; s3Endpoint: string | null; name?: string }>; dbs: Array<{ id: string; name: string; backupDestinationId: string | null }>; backupNow?: (attempt: number) => Promise<{ status: string; errorTail?: string | null }> }) => {
    const updates: unknown[] = [];
    let calls = 0;
    const prisma = {
      database: { findMany: async () => o.dbs, findUnique: async ({ where }: { where: { id: string } }) => o.dbs.find((d) => d.id === where.id) ?? null },
      backupDestination: { findMany: async () => o.dests },
      projectMove: { update: async ({ data }: { data: { plan: unknown } }) => void updates.push(data.plan) },
    };
    // the agent: the command the runner sends runs in a real shell
    // (async: the relay of the lab lives in this process, a blocking spawn would keep it from answering the very command it is meant to answer)
    const agentWs = {
      sendCommand: async (_server: string, command: string) => {
        const r = await lab.runScript(command).done;
        return { exitCode: r.status ?? 1, output: r.out };
      },
    };
    const backups = { backupNow: async () => o.backupNow!(++calls) };
    const svc = new ProjectMoveRunnerService(prisma as never, { log: async () => undefined } as never, agentWs as never, {} as never, {} as never, {} as never, {} as never, backups as never, {} as never, {} as never, {} as never);
    svc.pollMs = 0;
    return { svc, updates, calls: () => calls };
  };
  const moveRow = (dbId: string) => ({ id: "pm1", targetServerId: "s2", actorId: "u1", plan: { dbs: { [dbId]: { configOnly: false } } }, items: [{ kind: "database", refId: dbId, name: "main", childId: null, phase: "pending", tempAddress: null }] });
  const lastDetail = (updates: unknown[]) => (updates.at(-1) as { failureInfo?: { app: string; detail: string } } | undefined)?.failureInfo;

  describe("row 28: a database without S3 storage stops the move up front", () => {
    const app: PlanApp = { id: "a1", name: "web", serverId: "s1", status: "RUNNING", linkedDbIds: [] };
    const db = (over: Partial<PlanDb> = {}): PlanDb => ({ id: "d1", name: "main", engine: "POSTGRES", serverId: "s1", status: "RUNNING", backupDestinationId: "dest1", extraVolumes: 0, pitrEnabled: false, outsideLinkedApps: [], ...over });
    const plan = (dbs: PlanDb[]) =>
      planProjectMove({ sourceServerId: "s1", targetServerId: "s2", apps: [app], dbs, agentOnline: { source: true, target: true }, serversReady: { source: true, target: true }, backupEngines: new Set(["POSTGRES"]), activeProjectMove: false, appPreflight: {}, appsWithActiveMove: new Set() } as PlanInput);

    it("the plan blocks, naming the database, and the run's own access check stops before anything is touched; with a storage that answers, neither does", async () => {
      expect(plan([db({ backupDestinationId: null })]).blockers).toEqual([{ code: "db_needs_s3_destination", ref: "main" }]);
      expect(plan([db()]).blockers).toEqual([]);
      // no destination at all, and a destination that is not S3 (a local directory of the source cannot reach another server)
      for (const dest of [null, { id: "dest1", type: "LOCAL", s3Endpoint: null }]) {
        const t = runnerFor({ dests: dest ? [dest] : [], dbs: [{ id: "d1", name: "main", backupDestinationId: dest ? "dest1" : null }] });
        await expect((t.svc as unknown as { accessCheck(r: unknown): Promise<void> }).accessCheck(moveRow("d1"))).rejects.toMatchObject({ code: "access_check_failed" });
        expect(lastDetail(t.updates)).toEqual({ app: "main", detail: "access: the database has no S3 backup storage, so its data cannot reach another server" });
      }
      const ok = runnerFor({ dests: [{ id: "dest1", type: "S3", s3Endpoint: `http://127.0.0.1:${lab.port}` }], dbs: [{ id: "d1", name: "main", backupDestinationId: "dest1" }] });
      await expect((ok.svc as unknown as { accessCheck(r: unknown): Promise<void> }).accessCheck(moveRow("d1"))).resolves.toBeUndefined();
      expect(ok.updates).toEqual([]);
    });
  });

  describe("row 29: a target that cannot reach the storage stops before anything is touched", () => {
    const check = (endpoint: string) => {
      const t = runnerFor({ dests: [{ id: "dest1", type: "S3", s3Endpoint: endpoint }], dbs: [{ id: "d1", name: "main", backupDestinationId: "dest1" }] });
      return { ...t, run: () => (t.svc as unknown as { accessCheck(r: unknown): Promise<void> }).accessCheck(moveRow("d1")) };
    };

    it("the real reachability script, run against a port nothing listens on, stops the move and writes the address; against the real MinIO it passes", async () => {
      const closed = spawnSync(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: "utf8" }).stdout.trim();
      const dead = check(`http://127.0.0.1:${closed}`);
      await expect(dead.run()).rejects.toBeInstanceOf(StepError);
      expect(lastDetail(dead.updates)).toEqual({ app: "main", detail: `access: the target server cannot reach the backup storage (127.0.0.1:${closed}) over HTTPS; check its outbound firewall` });
      // MinIO answers (any HTTP status is an answer: 403 without keys), so the same script passes
      const alive = check(`http://127.0.0.1:${lab.port}`);
      await expect(alive.run()).resolves.toBeUndefined();
    });

    it("a storage that goes away is found by the same script (the relay refuses), and found again once it is back", async () => {
      await lab.cut();
      const down = check(`http://127.0.0.1:${lab.relayPort}`);
      await expect(down.run()).rejects.toMatchObject({ code: "access_check_failed" });
      await lab.resume();
      await expect(check(`http://127.0.0.1:${lab.relayPort}`).run()).resolves.toBeUndefined();
    });
  });

  describe("row 34: an upload cut half-way is classified and retried", () => {
    it("the real upload script, its link cut mid-stream, fails with a reason that says 'retry'; nothing is left at the key; the same script then succeeds", async () => {
      const first = lab.runScript(uploadScript("db34", 20, 0.5));
      await new Promise((r) => setTimeout(r, 3500));
      await lab.cut();
      const res = await first.done;
      expect(res.status).not.toBe(0);
      const kind = classifyStorageFailure(res.out);
      expect(["unreachable", "timeout", "other"]).toContain(kind); // never "quota" or "refused": a wait can heal this
      expect(isRetryableStorageFailure(kind)).toBe(true);
      expect(lab.objectSize(`db34/${FILE}`)).toBeNull(); // the half-sent object is not stored
      await lab.resume();
      const again = await lab.runScript(uploadScript("db34", 3, 0.1)).done;
      expect(again.out).toContain("TUGRA_BACKUP_SIZE");
      expect(again.status).toBe(0);
      expect(lab.objectSize(`db34/${FILE}`)).toBeGreaterThan(2_900_000);
    }, 180_000);

    it("the move runner's own backup loop retries the cut upload and finishes; the reason of the first failure is not shown as the move's", async () => {
      let first = "";
      const t = runnerFor({
        dests: [{ id: "dest1", type: "S3", s3Endpoint: `http://127.0.0.1:${lab.relayPort}`, name: "minio" }],
        dbs: [{ id: "d1", name: "main", backupDestinationId: "dest1" }],
        backupNow: async (attempt) => {
          const run = lab.runScript(uploadScript("db34b", attempt === 1 ? 20 : 2, attempt === 1 ? 0.5 : 0.1));
          if (attempt === 1) {
            await new Promise((r) => setTimeout(r, 3500));
            await lab.cut();
          } else await lab.resume();
          const r = await run.done;
          if (attempt === 1) first = r.out;
          return r.status === 0 ? { status: "SUCCESS" } : { status: "FAILED", errorTail: r.out.slice(-4000) };
        },
      });
      const b = await (t.svc as unknown as { backupToStorage(row: unknown, it: unknown, plan: unknown, save: () => Promise<void>): Promise<{ status: string }> }).backupToStorage(
        { id: "pm1", actorId: "u1" },
        { refId: "d1", name: "main" },
        {},
        async () => undefined,
      );
      expect(b.status).toBe("SUCCESS");
      expect(t.calls()).toBe(2);
      expect(isRetryableStorageFailure(classifyStorageFailure(first))).toBe(true);
      expect(lab.objectSize(`db34b/${FILE}`)).toBeGreaterThan(1_900_000);
    }, 180_000);
  });

  describe("row 35: a full bucket gives a clear quota failure", () => {
    const QUOTA_BUCKET = "tugra-test-quota";
    beforeAll(() => {
      expect(lab.mcDirect("mb", `tdest/${QUOTA_BUCKET}`).status).toBe(0);
      expect(lab.mcDirect("quota", "set", `tdest/${QUOTA_BUCKET}`, "--size", "1MiB").status).toBe(0);
    });

    it("the real upload of more than the bucket's hard quota fails, MinIO's own words classify as 'quota' (not retried), and the same data into a bucket with room is stored", async () => {
      const over = await lab.runScript(uploadScript("db35", 4, 0.05, lab.dest({ bucket: QUOTA_BUCKET }))).done;
      expect(over.status).not.toBe(0);
      expect(over.out).toMatch(/quota/i);
      expect(classifyStorageFailure(over.out)).toBe("quota");
      expect(isRetryableStorageFailure("quota")).toBe(false);
      expect(lab.mcDirect("stat", `tdest/${QUOTA_BUCKET}/db35/${FILE}`).status).not.toBe(0);
      const room = await lab.runScript(uploadScript("db35", 4, 0.05)).done;
      expect(room.status).toBe(0);
      expect(lab.objectSize(`db35/${FILE}`)).toBeGreaterThan(3_900_000);
    }, 120_000);

    it("the move runner fails at once with storage_quota and the storage named, and does not try again", async () => {
      const t = runnerFor({
        dests: [{ id: "dest1", type: "S3", s3Endpoint: `http://127.0.0.1:${lab.relayPort}`, name: "minio" }],
        dbs: [{ id: "d1", name: "main", backupDestinationId: "dest1" }],
        backupNow: async () => {
          const r = await lab.runScript(uploadScript("db35b", 4, 0.05, lab.dest({ bucket: QUOTA_BUCKET }))).done;
          return r.status === 0 ? { status: "SUCCESS" } : { status: "FAILED", errorTail: r.out.slice(-4000) };
        },
      });
      const plan: { failureInfo?: { app: string; detail: string } } = {};
      const err = await (t.svc as unknown as { backupToStorage(row: unknown, it: unknown, plan: unknown, save: () => Promise<void>): Promise<unknown> })
        .backupToStorage({ id: "pm1", actorId: "u1" }, { refId: "d1", name: "main" }, plan, async () => undefined)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StepError);
      expect((err as StepError).code).toBe("storage_quota");
      expect(t.calls()).toBe(1);
      expect(plan.failureInfo?.detail).toBe(`backup: the backup storage "minio" (127.0.0.1:${lab.relayPort}) is full or over its quota, so the database could not be uploaded`);
    }, 120_000);
  });
});
