import { PrismaClient } from "@prisma/client";
import { PgLeaseStore } from "../src/ha/hub-lease.store";

/** The lease row against the real database: the unit specs use an in-memory row, so two copies that ask at the same moment can only be seen here. */
describe("hub lease on Postgres (e2e)", () => {
  const admin = new PrismaClient();
  const a = PgLeaseStore.connect();
  const b = PgLeaseStore.connect();
  const A = { holder: "e2e-a", address: "a:3009" };
  const B = { holder: "e2e-b", address: "b:3009" };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeEach(() => admin.hubLeader.deleteMany());
  afterAll(async () => {
    await admin.hubLeader.deleteMany();
    await Promise.all([a.close(), b.close(), admin.$disconnect()]);
  });

  it("two copies that ask at the same moment: one wins, on an empty table and on an expired lease", async () => {
    for (let round = 1; round <= 20; round++) {
      const r = await Promise.all([a.claim(A, 60_000), b.claim(B, 60_000)]);
      expect(r.filter((x) => x.won)).toHaveLength(1);
      const row = await admin.hubLeader.findUniqueOrThrow({ where: { id: "leader" } });
      expect(row.epoch).toBe(round);
      expect(r.find((x) => !x.won)).toEqual({ won: false, leader: { holder: row.holder, address: row.address, epoch: round } });
      await admin.hubLeader.update({ where: { id: "leader" }, data: { expiresAt: new Date(0) } });
    }
  });

  it("only the holder of the current epoch renews and releases", async () => {
    await expect(a.claim(A, 60_000)).resolves.toEqual({ won: true, epoch: 1 });
    await expect(b.renew({ holder: B.holder, epoch: 1 }, 60_000)).resolves.toBe(false);
    await expect(a.renew({ holder: A.holder, epoch: 2 }, 60_000)).resolves.toBe(false);
    await expect(a.renew({ holder: A.holder, epoch: 1 }, 60_000)).resolves.toBe(true);
    await b.release({ holder: B.holder, epoch: 1 });
    await expect(b.claim(B, 60_000)).resolves.toMatchObject({ won: false });
    await a.release({ holder: A.holder, epoch: 1 });
    await expect(a.renew({ holder: A.holder, epoch: 1 }, 60_000)).resolves.toBe(false); // a late renewal does not bring it back
    await expect(b.claim(B, 60_000)).resolves.toEqual({ won: true, epoch: 2 });
  });

  it("a lease that is not renewed runs out by the database's clock", async () => {
    await a.claim(A, 300);
    await expect(b.claim(B, 60_000)).resolves.toMatchObject({ won: false });
    await sleep(500);
    await expect(a.renew({ holder: A.holder, epoch: 1 }, 60_000)).resolves.toBe(false);
    await expect(b.claim(B, 60_000)).resolves.toEqual({ won: true, epoch: 2 });
  });

  it("the same process may ask again (its first answer was lost on the way) and keeps its turn", async () => {
    await a.claim(A, 60_000);
    await expect(a.claim(A, 60_000)).resolves.toEqual({ won: true, epoch: 1 });
    await expect(a.renew({ holder: A.holder, epoch: 1 }, 60_000)).resolves.toBe(true);
    await a.release({ holder: A.holder, epoch: 1 });
    await expect(a.claim(A, 60_000)).resolves.toEqual({ won: true, epoch: 2 });
  });
});
