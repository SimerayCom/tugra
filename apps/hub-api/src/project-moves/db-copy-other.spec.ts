import { OtherDbCopyService } from "./db-copy-other";

const RS = "storage:\n  dbPath: /data/db\nreplication:\n  replSetName: rs0\nnet:\n  port: 27017\n";

function make(row: { engine: string; configFileEnc: string | null } | null, text = RS) {
  const prisma = { database: { findUnique: jest.fn(async () => row) } };
  const crypto = { decrypt: jest.fn(() => text) };
  const databases = { setConfigFile: jest.fn(async () => ({ restartRequired: false })) };
  return { svc: new OtherDbCopyService(prisma as never, crypto as never, databases as never), databases };
}

describe("OtherDbCopyService (row 19: the copy of a replica-set member is the single node the move promised)", () => {
  it("takes the replication block out of the copy's config and keeps the rest", async () => {
    const { svc, databases } = make({ engine: "MONGO", configFileEnc: "enc" });
    expect(await svc.standaloneCopy("u1", "copy1")).toBe(true);
    expect(databases.setConfigFile).toHaveBeenCalledWith("u1", "copy1", "storage:\n  dbPath: /data/db\nnet:\n  port: 27017\n");
  });

  it("leaves a config without a replica set, a database without a config, and any other engine alone", async () => {
    for (const [row, text] of [
      [{ engine: "MONGO", configFileEnc: "enc" }, "storage:\n  dbPath: /data/db\n"],
      [{ engine: "MONGO", configFileEnc: null }, RS],
      [{ engine: "REDIS", configFileEnc: "enc" }, RS],
      [null, RS],
    ] as const) {
      const { svc, databases } = make(row, text);
      expect(await svc.standaloneCopy("u1", "copy1")).toBe(false);
      expect(databases.setConfigFile).not.toHaveBeenCalled();
    }
  });
});

describe("OtherDbCopyService.checkTargetVersion (the real server that will receive the data)", () => {
  const probe = (version: string | null, fcv?: string | null) => ({ engine: "MONGO", probe: { version, fcv }, image: "mongo:latest", configReplicaSet: null, name: "m" });
  function make(src: unknown, dst: unknown) {
    const probes = { probeDatabase: jest.fn(async (id: string) => (id === "src" ? src : dst)) };
    return new OtherDbCopyService({} as never, {} as never, {} as never, probes as never);
  }

  it("a copy that is the same or newer, with a feature-compatibility version that is the same or newer, can take the data", async () => {
    expect(await make(probe("7.0.14", "7.0"), probe("7.0.14", "7.0")).checkTargetVersion("src", "dst")).toBeNull();
    expect(await make(probe("6.0.2", "6.0"), probe("7.0.1", "7.0")).checkTargetVersion("src", "dst")).toBeNull();
  });

  it("anything older, or anything that cannot be established (`latest`, a digest, a failed probe), blocks", async () => {
    expect(await make(probe("7.0.14", "7.0"), probe("6.0.9", "6.0")).checkTargetVersion("src", "dst")).toBe("copy_older");
    expect(await make(probe("7.0.14", "7.0"), probe("7.0.14", "6.0")).checkTargetVersion("src", "dst")).toBe("fcv_older");
    expect(await make(probe("7.0.14", "7.0"), probe("7.0.14", null)).checkTargetVersion("src", "dst")).toBe("fcv_unknown");
    expect(await make(probe(null, "7.0"), probe("7.0.14", "7.0")).checkTargetVersion("src", "dst")).toBe("version_unknown");
    expect(await make(probe("7.0.14", "7.0"), { ...probe("7.0.14", "7.0"), probe: null }).checkTargetVersion("src", "dst")).toBe("unreadable");
    expect(await make(probe("7.0.14", "7.0"), null).checkTargetVersion("src", "dst")).toBe("unreadable");
  });

  it("an engine without the check, or no probe service, passes", async () => {
    const sql = { engine: "MYSQL", probe: { version: "8.4.13" }, image: "mysql:8", configReplicaSet: null, name: "m" };
    expect(await make(sql, { ...sql, probe: { version: "8.0.30" } }).checkTargetVersion("src", "dst")).toBe("copy_older");
    expect(await make({ ...sql, engine: "POSTGRES" }, { ...sql, engine: "POSTGRES" }).checkTargetVersion("src", "dst")).toBeNull();
    expect(await new OtherDbCopyService({} as never, {} as never, {} as never).checkTargetVersion("src", "dst")).toBeNull();
  });
});
