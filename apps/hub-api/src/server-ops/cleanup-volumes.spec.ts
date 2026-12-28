import { ConflictException, ForbiddenException } from "@nestjs/common";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onIdleServer } from "../common/idle-server-fixture";
import { CleanupRunnerService } from "./cleanup-runner.service";
import { CleanupService } from "./cleanup.service";
import { CLEANUP_VOLUMES_MAX, buildCleanupVolumesScript, parseCleanupVolumes } from "./cleanup-volumes";
import { fillTemplate, opTemplates } from "./template-ops";
import { parseVolumeRemove } from "./volume-script";

const A = "a".repeat(64);
const B = "b".repeat(64);
const MADE = "2026-12-20T10:00:00Z";
interface Vol {
  created: string;
  used?: boolean;
  /** a named volume: no anonymous label */
  named?: boolean;
}

// The scripts themselves in a real shell, against a docker whose volumes are files.
class Box {
  readonly dir = mkdtempSync(join(tmpdir(), "tugra-cv-"));
  constructor(volumes: Record<string, Vol>) {
    writeFileSync(
      join(this.dir, "docker"),
      `#!/bin/sh
D='${this.dir}'
echo "$*" >> "$D/calls"
case "$*" in
  "volume ls -q --filter dangling=true"*) awk '$3=="free" && $4=="anonymous" {print $1}' "$D/vols";;
  "volume ls -q") awk '{print $1}' "$D/vols";;
  "volume inspect -f {{.Name}} {{.CreatedAt}} "*) shift 4; for v; do awk -v v="$v" '$1==v {print $1, $2}' "$D/vols"; done;;
  "volume inspect -f {{.Mountpoint}} "*) shift 4; echo "/var/lib/docker/volumes/$1/_data";;
  "volume inspect -f {{index"*) :;;
  "volume inspect -f {{.Driver}}"*) shift 4; awk -v v="$1" '$1==v {print "local", $2, ($4=="anonymous" ? $4 : "")}' "$D/vols";;
  "volume rm "*) grep -q "^$3 [^ ]* used" "$D/vols" && exit 1; grep -v "^$3 " "$D/vols" > "$D/next"; mv "$D/next" "$D/vols";;
  "ps -aq --no-trunc") grep -q ' used ' "$D/vols" && echo c1;;
  "inspect -f "*Name*) awk '$3=="used" {print $1}' "$D/vols";;
  "inspect -f "*) awk '$3=="used" {print "/var/lib/docker/volumes/" $1 "/_data"}' "$D/vols";;
  "info --format"*) echo "inactive false";;
esac
exit 0
`,
      { mode: 0o755 },
    );
    this.set(volumes);
  }
  set(volumes: Record<string, Vol>): void {
    writeFileSync(join(this.dir, "vols"), Object.entries(volumes).map(([n, v]) => `${n} ${v.created} ${v.used ? "used" : "free"} ${v.named ? "named" : "anonymous"}\n`).join(""));
  }
  sh(script: string): string {
    return execFileSync("sh", ["-c", script], { env: { PATH: `${this.dir}:${process.env.PATH}` }, encoding: "utf8" });
  }
  names(): string[] {
    return readFileSync(join(this.dir, "vols"), "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")[0]!);
  }
}

describe("volumes of an approved cleanup", () => {
  const boxes: Box[] = [];
  afterEach(() => boxes.splice(0).forEach((b) => rmSync(b.dir, { recursive: true, force: true })));

  /** A server whose agent answers from a Box; `old`: an agent without the operation. */
  function make(volumes: Record<string, Vol>, over: Record<string, unknown> = {}, old = false) {
    const box = new Box(volumes);
    boxes.push(box);
    const server: Record<string, unknown> = { id: "s1", name: "node-1", teamId: "t1", cleanupVolumes: true, cleanupAskFirst: false, cleanupPending: null, bulkProtected: false, ...over };
    const ops: string[] = [];
    const scripts: string[] = [];
    const agentWs = {
      isOnline: () => true,
      supportsOp: (_s: string, op: string) => !old && op.startsWith("cleanup."),
      agentSupports: () => !old,
      sendOp: jest.fn(async (_s: string, op: string, args: Record<string, string>) => {
        ops.push(op === "cleanup.prune" ? `${op} volumes=${args.volumes}` : op);
        if (op === "cleanup.volumes") return { exitCode: 0, output: box.sh(buildCleanupVolumesScript()) };
        if (op === "cleanup.volume-remove") return { exitCode: 0, output: box.sh(fillTemplate(opTemplates()[op], args)!) };
        return { exitCode: 0, output: "" };
      }),
      sendCommand: jest.fn(async (_s: string, script: string) => {
        scripts.push(script);
        return { exitCode: 0, output: "" };
      }),
    };
    const prisma = {
      server: {
        findUnique: jest.fn(async () => ({ ...server })),
        update: jest.fn(async ({ data }: { data: object }) => Object.assign(server, data)),
        updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: { cleanupPending: unknown } }) => {
          const { id: _id, cleanupPending: at, ...rest } = where as { id: string; cleanupPending?: { equals: string } };
          const kept = server.cleanupPending as { preparedAt?: string } | null;
          if (Object.entries(rest).some(([k, v]) => server[k] !== v) || (at && kept?.preparedAt !== at.equals)) return { count: 0 };
          server.cleanupPending = data.cleanupPending && typeof data.cleanupPending === "object" && "preparedAt" in data.cleanupPending ? data.cleanupPending : null;
          return { count: 1 };
        }),
      },
      deployment: { count: jest.fn().mockResolvedValue(0) },
    };
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("MEMBER") };
    const audit = { log: jest.fn() };
    const runner = new CleanupRunnerService(onIdleServer(prisma) as never, audit as never, agentWs as never, { fireForEvent: jest.fn().mockResolvedValue(undefined) } as never);
    const service = new CleanupService(prisma as never, access as never, audit as never, runner, {} as never, agentWs as never);
    return { box, server, service, runner, ops, scripts, access, prisma };
  }

  it("removes what was on the list and nothing that became unused since, although their number is the same", async () => {
    const { box, service, ops } = make({ [A]: { created: MADE }, [B]: { created: MADE, used: true } });
    const seen = await service.preview("u1", "s1");
    expect(seen.volumes).toEqual({ state: "listed", total: 1, candidates: [{ name: A, createdAt: MADE }] });
    box.set({ [A]: { created: MADE, used: true }, [B]: { created: MADE } });
    const r = await service.approve("u1", "s1", seen.preparedAt);
    expect(r).toMatchObject({ ok: true, volumes: { removed: 0, left: 1 } });
    expect(box.names()).toEqual([A, B]);
    expect(ops).toContain("cleanup.prune volumes=false"); // images and cache went all the same
  });

  it("removes an unchanged volume once; the same approval does not run again", async () => {
    const { box, service } = make({ [A]: { created: MADE }, [B]: { created: MADE, used: true } });
    const seen = await service.preview("u1", "s1");
    expect(await service.approve("u1", "s1", seen.preparedAt)).toMatchObject({ ok: true, volumes: { removed: 1, left: 0 } });
    expect(box.names()).toEqual([B]);
    box.set({ [A]: { created: MADE } });
    await expect(service.approve("u1", "s1", seen.preparedAt)).rejects.toThrow(ConflictException);
    expect(box.names()).toEqual([A]);
  });

  it("keeps a volume that was made again under the same name, and a named one", async () => {
    const { box, service } = make({ [A]: { created: MADE }, [B]: { created: MADE } });
    const seen = await service.preview("u1", "s1");
    box.set({ [A]: { created: "2026-12-28T09:00:00Z" }, [B]: { created: MADE, named: true } });
    expect((await service.approve("u1", "s1", seen.preparedAt)).volumes).toEqual({ removed: 0, left: 2 });
    expect(box.names()).toEqual([A, B]);
  });

  it("without an approved list a run someone asks for leaves every volume", async () => {
    const { box, service, ops } = make({ [A]: { created: MADE } });
    expect(await service.cleanupNow("u1", "s1")).toMatchObject({ ok: true });
    await (await service.prepareRun("u1", "s1"))(() => undefined);
    expect(box.names()).toEqual([A]);
    expect(ops.filter((o) => o.startsWith("cleanup.prune"))).toEqual(["cleanup.prune volumes=false", "cleanup.prune volumes=false"]);
  });

  it("an agent that cannot tell the volumes apart keeps them and cleans up the rest", async () => {
    const { service, scripts } = make({ [A]: { created: MADE } }, {}, true);
    const seen = await service.preview("u1", "s1");
    expect(seen.volumes).toEqual({ state: "agent_outdated", total: 0, candidates: [] });
    await service.cleanupNow("u1", "s1");
    expect(scripts.join("\n")).toContain("docker image prune -f");
    expect(scripts.join("\n")).not.toMatch(/volume (prune|rm)/);
  });

  it("an approval kept from before the volumes were named removes none", async () => {
    const old = { preparedAt: "2026-12-24T10:00:00.000Z", items: [{ kind: "volumes", count: 1, bytes: null }], totalBytes: 0, cacheKeepGb: 10, journalKeepMb: 500 };
    const { box, service, ops } = make({ [A]: { created: MADE } }, { cleanupAskFirst: true, cleanupPending: old });
    expect((await service.state("u1", "s1")).waiting).toEqual({ ...old, items: [] }); // and does not say that one goes
    await service.approve("u1", "s1", old.preparedAt);
    expect(box.names()).toEqual([A]);
    expect(ops).toContain("cleanup.prune volumes=false");
  });

  it("the automatic cleanup of a server that does not ask first works as before", async () => {
    const { runner, ops } = make({ [A]: { created: MADE } });
    await runner.runCleanup("s1", "scheduler");
    expect(ops).toContain("cleanup.prune volumes=true");
  });

  it("a preview someone looked at is not shown as waiting, works on a protected server, and takes the place of one that waits", async () => {
    const look = make({ [A]: { created: MADE } }, { cleanupAskFirst: true, bulkProtected: true });
    const seen = await look.service.preview("u1", "s1");
    expect((await look.service.state("u1", "s1")).waiting).toBeNull();
    expect((await look.service.approve("u1", "s1", seen.preparedAt)).volumes).toEqual({ removed: 1, left: 0 });

    const waits = make({ [A]: { created: MADE } }, { cleanupAskFirst: true });
    await waits.runner.runCleanup("s1", "scheduler");
    const again = await waits.service.preview("u1", "s1");
    expect((await waits.service.state("u1", "s1")).waiting).toEqual(again);
  });

  it("which volumes wait is for those who may clean up; others see how many", async () => {
    const { service, runner, access } = make({ [A]: { created: MADE } }, { cleanupAskFirst: true });
    await runner.runCleanup("s1", "scheduler");
    expect((await service.state("u1", "s1")).waiting?.volumes?.candidates).toEqual([{ name: A, createdAt: MADE }]);
    access.requirePermission.mockRejectedValue(new ForbiddenException("no"));
    const other = (await service.state("u2", "s1")).waiting;
    expect(other).not.toHaveProperty("volumes");
    expect(other?.items).toContainEqual({ kind: "volumes", count: 1, bytes: null });
  });

  it("a look goes by what waits when it ends, not when it began, and by the limits it was made with", async () => {
    const during = async (change: (server: Record<string, unknown>, waiting: unknown) => void) => {
      const d = make({ [A]: { created: MADE } }, { cleanupAskFirst: true, cleanupCacheKeepGb: 10, cleanupJournalKeepMb: 500 });
      await d.runner.runCleanup("s1", "scheduler");
      const waiting = d.server.cleanupPending;
      const look = d.runner.preview.bind(d.runner);
      jest.spyOn(d.runner, "preview").mockImplementationOnce(async (s) => {
        const seen = await look(s);
        change(d.server, waiting);
        return seen;
      });
      return d;
    };
    const dismissed = await during((s) => void (s.cleanupPending = null));
    await dismissed.service.preview("u1", "s1");
    expect((await dismissed.service.state("u1", "s1")).waiting).toBeNull(); // it does not come back

    const prepared = await during((s, waiting) => void (s.cleanupPending = waiting));
    prepared.server.cleanupPending = null; // nothing waits when the look begins
    const seen = await prepared.service.preview("u1", "s1");
    expect((await prepared.service.state("u1", "s1")).waiting).toEqual(seen); // and still waits afterwards

    const limits = await during((s) => void Object.assign(s, { cleanupCacheKeepGb: 20, cleanupPending: null }));
    await expect(limits.service.preview("u1", "s1")).rejects.toThrow(ConflictException);
    expect(limits.server.cleanupPending).toBeNull();
  });

  it("a setting that changed while the server was asked needs a new look", async () => {
    const { service, prisma } = make({ [A]: { created: MADE } });
    prisma.server.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.preview("u1", "s1")).rejects.toThrow(ConflictException);
  });

  it("the agent's rules take a full name and a time, and nothing else", () => {
    const t = opTemplates()["cleanup.volume-remove"];
    expect(fillTemplate(t, { name: A, created: MADE })).toContain("docker volume rm");
    for (const name of ["data", A.slice(1), `${A}a`, A.toUpperCase()]) expect(fillTemplate(t, { name, created: MADE })).toBeNull();
    for (const created of ["", "yesterday", "2026-12-20", `${MADE} anonymous`]) expect(fillTemplate(t, { name: A, created })).toBeNull();
  });

  it("a list that was cut is no list, and one approval holds a bounded number", () => {
    const row = (i: number) => `${i.toString(16).padStart(64, "0")} ${MADE}`;
    const rows = Array.from({ length: CLEANUP_VOLUMES_MAX }, (_, i) => row(i));
    expect(parseCleanupVolumes(["TUGRA_VOL_CANDS 250", ...rows, "TUGRA_VOL_CANDS_END"].join("\n"))).toMatchObject({ total: 250, candidates: { length: CLEANUP_VOLUMES_MAX } });
    expect(parseCleanupVolumes(["TUGRA_VOL_CANDS 250", ...rows].join("\n"))).toBeNull();
    expect(parseCleanupVolumes(["TUGRA_VOL_CANDS 2", row(1), "TUGRA_VOL_CANDS_END"].join("\n"))).toBeNull();
    expect(parseCleanupVolumes("TUGRA_VOL_CANDS 0\n\nTUGRA_VOL_CANDS_END\n")).toEqual({ total: 0, candidates: [] });
    expect(parseVolumeRemove("TUGRA_VOL_RM gone")).toBe("gone");
  });
});
