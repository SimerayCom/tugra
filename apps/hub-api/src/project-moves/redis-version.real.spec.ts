import { spawn, spawnSync } from "node:child_process";
import { OtherDbCopyService } from "./db-copy-other";
import { OtherDbPreflightService, assessOtherDbMoves } from "./db-move-preflight-other";

/**
 * Row R4 of the project-move matrix: a Redis / KeyDB copy that would run an OLDER server than its source is blocked (an RDB made by 7.x does
 * not load into 6.x). Real servers: a throwaway `redis:7` container as the source and a throwaway `redis:6.2` one as the older target (both
 * `--rm`, no volume, no published port), asked by the product's own probe script through a real `docker exec`; the product's own services
 * (`OtherDbPreflightService`, `OtherDbCopyService`, `assessOtherDbMoves`) judge what the servers answered. The database rows and the agent
 * socket around them are stand-ins (the socket runs the command in a real shell here).
 */
const have = (image: string) => spawnSync("docker", ["image", "inspect", image], { encoding: "utf8" }).status === 0;
const PW = "pw";
const SRC = "tugra-test-r4-src";
const OLD = "tugra-test-r4-old";
const NEW = "tugra-test-r4-new";
const container = (id: string) => `tugra_db_${id}`;

(spawnSync("docker", ["info"]).status === 0 && have("redis:7") && have("redis:6.2") ? describe : describe.skip)("R4: a copy on an older Redis than its source is blocked", () => {
  const images: Record<string, string> = { [SRC]: "redis:7", [OLD]: "redis:6.2", [NEW]: "redis:7" };
  beforeAll(() => {
    for (const id of Object.keys(images)) {
      spawnSync("docker", ["rm", "-f", container(id)]);
      const r = spawnSync("docker", ["run", "-d", "--rm", "--name", container(id), images[id], "redis-server", "--requirepass", PW, "--save", "", "--appendonly", "no"], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(`could not start ${id}: ${r.stderr}`);
    }
    for (const id of Object.keys(images)) for (let i = 0; i < 100 && spawnSync("docker", ["exec", "-e", `REDISCLI_AUTH=${PW}`, container(id), "redis-cli", "PING"], { encoding: "utf8" }).stdout.trim() !== "PONG"; i++) spawnSync("sleep", ["0.2"]);
  }, 120_000);
  afterAll(() => {
    for (const id of Object.keys(images)) spawnSync("docker", ["rm", "-f", container(id)]);
  });

  /** The product's services over real servers: a row per database (its image is what the record says), the agent socket a real shell. */
  const make = (rows: Record<string, { image: string }>) => {
    const prisma = {
      database: {
        findUnique: async ({ where }: { where: { id: string } }) => (rows[where.id] ? { id: where.id, name: where.id, engine: "REDIS", image: rows[where.id].image, credentials: "enc", configFileEnc: null, serverId: "s1" } : null),
        findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((id) => rows[id]).map((id) => ({ id, name: id, engine: "REDIS", image: rows[id].image, credentials: "enc", configFileEnc: null, hostPort: null })),
      },
    };
    const crypto = { decrypt: () => JSON.stringify({ username: "default", password: PW, database: "0" }) };
    const agentWs = {
      sendCommand: (_s: string, command: string) =>
        new Promise<{ exitCode: number; output: string }>((resolve) => {
          let out = "";
          const c = spawn("bash", ["-c", command]);
          c.stdout.on("data", (d: Buffer) => (out += d.toString()));
          c.stderr.on("data", (d: Buffer) => (out += d.toString()));
          c.on("close", (code) => resolve({ exitCode: code ?? 1, output: out }));
        }),
    };
    const probes = new OtherDbPreflightService(prisma as never, agentWs as never, crypto as never);
    return { probes, copy: new OtherDbCopyService(prisma as never, crypto as never, {} as never, probes) };
  };

  it("the probe reads the real version of each server", async () => {
    const t = make({ [SRC]: { image: "redis:7" }, [OLD]: { image: "redis:6.2" } });
    expect((await t.probes.probeDatabase(SRC))!.probe!.version).toMatch(/^7\./);
    expect((await t.probes.probeDatabase(OLD))!.probe!.version).toMatch(/^6\.2\./);
  }, 60_000);

  it("a source on 7.x with a copy that would run 6.2 is blocked (copy_older); the same versions, and a newer copy, pass", async () => {
    const t = make({ [SRC]: { image: "redis:7" }, [OLD]: { image: "redis:6.2" }, [NEW]: { image: "redis:7" } });
    expect(await t.copy.checkTargetVersion(SRC, OLD)).toBe("copy_older");
    expect(await t.copy.checkTargetVersion(SRC, NEW)).toBeNull(); // the passing case: the same server version
    expect(await t.copy.checkTargetVersion(OLD, SRC)).toBeNull(); // an older source into a newer copy loads
  }, 90_000);

  it("the preview's own check: a source that runs 7.x whose copy would be started from redis:6.2 is a db_version_downgrade blocker, naming the database; from redis:7 or newer it is not", async () => {
    const t = make({ [SRC]: { image: "redis:6.2" } }); // the record's image says 6.2, the server that runs is 7.x
    const down = await t.probes.assess({ databaseIds: [SRC], serverId: "s1", online: true, acknowledge: {} } as never).catch(() => null);
    // (the preview only asks RUNNING rows: the stand-in row list answers them all)
    expect(down).not.toBeNull();
    expect(down!.blockers).toContainEqual({ code: "db_version_downgrade", ref: SRC });
    const ok = make({ [SRC]: { image: "redis:7" } });
    expect((await ok.probes.assess({ databaseIds: [SRC], serverId: "s1", online: true, acknowledge: {} } as never)).blockers).toEqual([]);
    // the same judgement on what the real probe printed, without the services
    const probe = (await t.probes.probeDatabase(SRC))!.probe!;
    expect(assessOtherDbMoves([{ name: "x", engine: "REDIS", image: "redis:6.2", configReplicaSet: null, probe }], {}).blockers).toEqual([{ code: "db_version_downgrade", ref: "x" }]);
    expect(assessOtherDbMoves([{ name: "x", engine: "REDIS", image: "redis:7.4", configReplicaSet: null, probe }], {}).blockers).toEqual([]);
  }, 60_000);
});
