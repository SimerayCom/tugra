import { createServer, type Server } from "node:net";
import { describePg } from "./pg-lab";

describePg("pg-lab: a TCP cluster whose port another process already holds", (lab) => {
  let holder: Server | undefined;
  afterEach(() => new Promise<void>((r) => (holder ? holder.close(() => r()) : r())));

  it("starts on the next free port instead of failing the test that asked for it", async () => {
    const l = lab() as unknown as { nextPort: number };
    const taken = l.nextPort;
    holder = createServer();
    await new Promise<void>((r) => holder!.listen(taken, "127.0.0.1", () => r()));
    const c = lab().start("held", { tcp: true });
    expect(c.port).not.toBe(taken);
    expect(lab().sql("held", "app", "select 1").trim()).toBe("1");
  });
});
