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
