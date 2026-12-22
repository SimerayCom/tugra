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

describePg("pg-lab: a throwaway cluster does not wait for the disk", (lab) => {
  it("runs without fsync, also after a restart (on a busy disk each cluster took over a minute to make and stop)", () => {
    lab().start("fast");
    const shown = () => ["fsync", "synchronous_commit", "full_page_writes"].map((s) => lab().sql("fast", "app", `show ${s}`).trim());
    expect(shown()).toEqual(["off", "off", "off"]);
    lab().restart("fast");
    expect(shown()).toEqual(["off", "off", "off"]);
  });
});
