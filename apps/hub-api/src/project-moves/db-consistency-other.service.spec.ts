import { OtherDbConsistencyService, mismatchDetail } from "./db-consistency-other";

const CREDS = { username: "app", password: "app-secret-pw", database: "appdb" };
type Reply = { exitCode: number; output: string } | Error;

function make(engine: string, replies: Reply[]) {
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

const inv = (...tables: string[]) => [...tables.map((t) => `TUGRA_FP\tT\t${t}`), "TUGRA_FP\tH\tcolumns\ta", "TUGRA_FP\tH\tindexes\ta", "TUGRA_FP\tH\tviews\ta", "TUGRA_FP\tH\troutines\ta", "TUGRA_FP\tH\ttriggers\ta", "TUGRA_FP\tH\tevents\ta", "TUGRA_FP\tH\tforeign_keys\ta", "TUGRA_FP\tH\tchecks\ta", "TUGRA_FP\tH\trolemap\ta", "TUGRA_FP\tH\tdefaultroles\ta", "TUGRA_FP\tK\tapp@%", "TUGRA_FP\tN\tusers\tok", "TUGRA_FP\tU\t'app'@'%'\tu1", "TUGRA_FP_DONE", ""].join("\n");
const rows = (n: number, d = "dg") => `TUGRA_FP\tC\torders\t${n}\t${d}\nTUGRA_FP_DONE\n`;
const ok = (output: string): Reply => ({ exitCode: 0, output });

describe("OtherDbConsistencyService", () => {
  it("MySQL: reads the inventory of the source, then of the copy, then the rows of every table on each, on the database's own server", async () => {
    const { svc, sendCommand } = make("MYSQL", [ok(inv("orders")), ok(inv("orders")), ok(rows(12)), ok(rows(12))]);
    const r = await svc.check("src", "dst");
    expect(r).toMatchObject({ ok: true, unavailable: false });
    expect(sendCommand.mock.calls.map((c) => c[0])).toEqual(["s1", "s2", "s1", "s2"]);
    expect(String(sendCommand.mock.calls[2][1])).toContain("'orders'");
    expect(sendCommand.mock.calls[0][2]).toBe("backup");
  });

  it("more than a hundred tables are read in batches", async () => {
    const tables = Array.from({ length: 205 }, (_, i) => `t${i}`);
    const { svc, sendCommand } = make("MARIADB", [ok(inv(...tables)), ok(inv(...tables)), ...Array.from({ length: 6 }, () => ok("TUGRA_FP_DONE\n"))]);
    await svc.check("src", "dst");
    expect(sendCommand).toHaveBeenCalledTimes(2 + 3 * 2);
  });

  it("a copy with fewer rows is a mismatch with the table named; a copy with other content too", async () => {
    const a = make("MARIADB", [ok(inv("orders")), ok(inv("orders")), ok(rows(12)), ok(rows(11))]);
    const r = await a.svc.check("src", "dst");
    expect(r).toMatchObject({ ok: false, countsOk: false, unavailable: false, mismatches: ["table orders: 12 rows on the source, 11 on the copy"] });
    expect(mismatchDetail(r!)).toBe("check: table orders: 12 rows on the source, 11 on the copy");
    const b = make("MYSQL", [ok(inv("orders")), ok(inv("orders")), ok(rows(12, "x")), ok(rows(12, "y"))]);
    expect((await b.svc.check("src", "dst"))!.mismatches).toEqual(["table orders: the same 12 rows, but their content differs"]);
  });

  it("a read that fails twice is 'could not be checked', which fails like a mismatch; one that fails once is retried", async () => {
    const twice = make("MYSQL", [new Error("agent offline"), { exitCode: 1, output: "" }]);
    expect(await twice.svc.check("src", "dst")).toMatchObject({ ok: false, unavailable: true, mismatches: ["the source database could not be read, so the copy could not be checked"] });
    const rowsGone = make("MYSQL", [ok(inv("orders")), ok(inv("orders")), ok(rows(12)), { exitCode: 2, output: "" }, { exitCode: 2, output: "" }]);
    expect(await rowsGone.svc.check("src", "dst")).toMatchObject({ ok: false, unavailable: true, mismatches: ["the copy could not be read, so the copy could not be checked"] });
    const once = make("MYSQL", [{ exitCode: 1, output: "" }, ok(inv("orders")), ok(inv("orders")), ok(rows(12)), ok(rows(12))]);
    expect((await once.svc.check("src", "dst"))!.ok).toBe(true);
  });

  it("an orphan definer is accepted only when the owner said so, as the copy's application login", async () => {
    const withDef = (d: string) => inv("orders").replace("TUGRA_FP\tK", `TUGRA_FP\tD\tview\tv\t${d}\nTUGRA_FP\tK`);
    const mk = () => [ok(withDef("ghost@%")), ok(withDef("app@%")), ok(rows(1)), ok(rows(1))];
    expect((await make("MYSQL", mk()).svc.check("src", "dst"))!.ok).toBe(false);
    expect((await make("MYSQL", mk()).svc.check("src", "dst", { mapOrphanDefiners: true }))!.ok).toBe(true);
  });

  it("Mongo pages through the collections of both servers", async () => {
    const page = (n: number, tail: string) => ok(`TUGRA_FP\tN\t${n}\n${tail}TUGRA_FP_DONE\n`);
    const { svc, sendCommand } = make("MONGO", [page(1, "TUGRA_FP\tM\ts.o\t5\th\n"), page(1, "TUGRA_FP\tM\ts.o\t5\th\n")]);
    expect((await svc.check("src", "dst"))!.summary).toMatchObject({ objects: 1, rows: 5 });
    expect(String(sendCommand.mock.calls[0][1])).toContain("OFF=0,LIM=50");
  });

  it("Redis: reads the sums of both servers with the same base time; an empty answer is not a match", async () => {
    const sums = `TUGRA_FP\tK\t0${"\t0".repeat(69)}\nTUGRA_FP\tD\t1\nTUGRA_FP_DONE\n`;
    const { svc, sendCommand } = make("KEYDB", [ok(sums), ok(sums)]);
    expect((await svc.check("src", "dst"))!.ok).toBe(true);
    const base = /EVAL "\$LUA" 0 "\$cur" 500 (\d+)/;
    expect(String(sendCommand.mock.calls[0][1]).match(base)?.[1]).toBe(String(sendCommand.mock.calls[1][1]).match(base)?.[1]);
    expect(String(sendCommand.mock.calls[0][1])).toContain("keydb-cli");
    expect((await make("REDIS", [ok(""), ok("")]).svc.check("src", "dst"))!.ok).toBe(false);
  });

  it("an engine this check does not cover, or two different engines, answer null", async () => {
    expect(await make("POSTGRES", []).svc.check("src", "dst")).toBeNull();
    expect(await make("MYSQL", []).svc.check("src", "missing")).toBeNull();
  });

  it("an unexpected error is 'could not be checked', never a throw into the move", async () => {
    const { svc } = make("MYSQL", []);
    (svc as unknown as { crypto: { decrypt: () => never } }).crypto.decrypt = () => {
      throw new Error("bad key");
    };
    expect(await svc.check("src", "dst")).toMatchObject({ ok: false, unavailable: true });
  });

  it("no password is ever in what is returned", async () => {
    const { svc } = make("MYSQL", [ok(inv("orders")), ok(inv("orders")), ok(rows(12)), ok(rows(11))]);
    expect(JSON.stringify(await svc.check("src", "dst"))).not.toContain("app-secret-pw");
  });
});
