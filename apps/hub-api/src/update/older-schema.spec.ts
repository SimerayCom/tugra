import { Prisma } from "@prisma/client";
import { olderModels } from "./older-schema";

const all = () => new Map(Prisma.dmmf.datamodel.models.map((m) => [m.dbName ?? m.name, new Set(m.fields.filter((f) => f.kind !== "object").map((f) => f.dbName ?? f.name))]));

describe("reading a database an older release migrated", () => {
  it("nothing is changed when every column is there", () => {
    expect(olderModels(all()).size).toBe(0);
  });
  it("a column that is not there yet is not asked for and reads as its default; a missing table reads as empty", () => {
    const have = all();
    for (const c of ["bulkProtected", "agentVersion", "capabilities"]) have.get("Server")!.delete(c);
    have.delete("UpdateRun");
    const older = olderModels(have);
    expect([...older.keys()].sort()).toEqual(["Server", "UpdateRun"]);
    expect(older.get("UpdateRun")).toBeNull();
    const server = older.get("Server")!;
    expect(server.select).not.toHaveProperty("bulkProtected");
    expect(server.select).toHaveProperty("name", true);
    expect(server.absent).toMatchObject({ bulkProtected: false, agentVersion: null });
    expect(Array.isArray(server.absent.capabilities)).toBe(true);
  });
});
