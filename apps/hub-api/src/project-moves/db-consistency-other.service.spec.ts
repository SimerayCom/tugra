import { OtherDbConsistencyService, mismatchDetail } from "./db-consistency-other";

const CREDS = { username: "app", password: "app-secret-pw", database: "appdb" };

function make(engine: string, replies: Array<{ exitCode: number; output: string } | Error>) {
  const rows: Record<string, unknown> = {
    src: { id: "src", engine, image: "x", port: 1, hostPort: null, credentials: "enc", serverId: "s1" },
    dst: { id: "dst", engine, image: "x", port: 1, hostPort: null, credentials: "enc", serverId: "s2" },
  };
  const prisma = { database: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => rows[where.id] ?? null) } };
  const sendCommand = jest.fn(async (..._a: unknown[]) => {
    const r = replies.shift();
    if (!r) throw new Error("no reply left");
    if (r instanceof Error) throw r;
    return r;
  });
  const crypto = { decrypt: jest.fn(() => JSON.stringify(CREDS)) };
  return { svc: new OtherDbConsistencyService(prisma as never, { sendCommand } as never, crypto as never), sendCommand };
}

const sqlFp = (rows: number) => `TUGRA_FP\tT\torders\t${rows}\tx\nTUGRA_FP\tH\tcolumns\tabc\nTUGRA_FP\tN\tusers\tno\nTUGRA_FP_DONE\n`;

describe("OtherDbConsistencyService", () => {
  it("MySQL: reads the source on its server, then the copy on its own, told which tables to count exactly", async () => {
    const { svc, sendCommand } = make("MYSQL", [{ exitCode: 0, output: sqlFp(12) }, { exitCode: 0, output: sqlFp(12) }]);
    const r = await svc.check("src", "dst");
    expect(r).toMatchObject({ ok: true, unavailable: false });
    expect(sendCommand.mock.calls.map((c) => c[0])).toEqual(["s1", "s2"]);
    expect(String(sendCommand.mock.calls[1][1])).toContain("'list' 'orders'");
    expect(sendCommand.mock.calls[0][2]).toBe("backup");
  });

  it("a copy with fewer rows is a mismatch with the table named", async () => {
    const { svc } = make("MARIADB", [{ exitCode: 0, output: sqlFp(12) }, { exitCode: 0, output: sqlFp(11) }]);
    const r = await svc.check("src", "dst");
    expect(r).toMatchObject({ ok: false, countsOk: false, unavailable: false, mismatches: ["table orders: 12 rows on the source, 11 on the copy"] });
    expect(mismatchDetail(r!)).toBe("check: table orders: 12 rows on the source, 11 on the copy");
  });

  it("a read that fails twice is 'could not be checked', which fails like a mismatch; one that fails once is retried", async () => {
    const twice = make("MYSQL", [new Error("agent offline"), { exitCode: 1, output: "" }]);
    expect(await twice.svc.check("src", "dst")).toMatchObject({ ok: false, unavailable: true, mismatches: ["the source database could not be read, so the copy could not be checked"] });
    const copyGone = make("MYSQL", [{ exitCode: 0, output: sqlFp(12) }, { exitCode: 2, output: "" }, { exitCode: 2, output: "" }]);
    expect(await copyGone.svc.check("src", "dst")).toMatchObject({ ok: false, unavailable: true, mismatches: ["the copy could not be read, so the copy could not be checked"] });
    const once = make("MYSQL", [{ exitCode: 1, output: "" }, { exitCode: 0, output: sqlFp(12) }, { exitCode: 0, output: sqlFp(12) }]);
    expect((await once.svc.check("src", "dst"))!.ok).toBe(true);
  });

  it("Mongo and Redis dispatch to their own scripts", async () => {
    const mongo = make("MONGO", [{ exitCode: 0, output: "shop.orders\t5\t0\n" }, { exitCode: 0, output: "shop.orders\t5\t0\n" }]);
    expect((await mongo.svc.check("src", "dst"))!.summary).toMatchObject({ objects: 1, rows: 5 });
    expect(String(mongo.sendCommand.mock.calls[0][1])).toContain("tugra-verify");
    const redis = make("KEYDB", [{ exitCode: 0, output: "TUGRA_FP\tK\tdb0\t3\t0\nTUGRA_FP_DONE\n" }, { exitCode: 0, output: "TUGRA_FP\tK\tdb0\t3\t0\nTUGRA_FP_DONE\n" }]);
    expect((await redis.svc.check("src", "dst"))!.ok).toBe(true);
    expect(String(redis.sendCommand.mock.calls[0][1])).toContain("keydb-cli");
  });

  it("an engine this check does not cover, or two different engines, answer null", async () => {
    expect(await make("POSTGRES", []).svc.check("src", "dst")).toBeNull();
    const mixed = make("MYSQL", []);
    expect(await mixed.svc.check("src", "missing")).toBeNull();
  });

  it("an unexpected error is 'could not be checked', never a throw into the move", async () => {
    const { svc } = make("MYSQL", []);
    (svc as unknown as { crypto: { decrypt: () => never } }).crypto.decrypt = () => {
      throw new Error("bad key");
    };
    expect(await svc.check("src", "dst")).toMatchObject({ ok: false, unavailable: true });
  });

  it("no password is ever in what is returned", async () => {
    const { svc } = make("MYSQL", [{ exitCode: 0, output: sqlFp(12) }, { exitCode: 0, output: sqlFp(11) }]);
    expect(JSON.stringify(await svc.check("src", "dst"))).not.toContain("app-secret-pw");
  });
});
