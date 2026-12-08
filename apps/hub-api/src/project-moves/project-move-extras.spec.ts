import { gatherAppExtras } from "./project-move-extras";
import { envFingerprint } from "./project-move-env";

const apps = [
  { id: "a1", serverId: "s2", domain: "web.example.com", https: true },
  { id: "a2", serverId: "s2", domain: null, https: true },
];
const mk = (over: { names?: Record<string, string[] | null>; drains?: Array<{ appId: string; serverId: string }>; monitors?: Array<{ appId: string; target: string }>; noEnv?: boolean; breakDrains?: boolean } = {}) => ({
  prisma: {
    logDrain: { findMany: jest.fn(async () => { if (over.breakDrains) throw new Error("db down"); return over.drains ?? []; }) },
    monitor: { findMany: jest.fn(async () => over.monitors ?? []) },
  },
  apps: over.noEnv ? {} : { envKeyNames: jest.fn(async (id: string) => (over.names && id in over.names ? over.names[id] : [])) },
});

describe("gatherAppExtras: what the report needs to know about each moved app, by names and counts only", () => {
  it("reads the variables' names after the move and fingerprints them", async () => {
    const d = mk({ names: { a1: ["A", "B"], a2: ["X"] } });
    const out = await gatherAppExtras(d as never, apps, "s2");
    expect(out.get("a1")?.envAfter).toEqual(envFingerprint(["A", "B"]));
    expect(out.get("a2")?.envAfter).toEqual(envFingerprint(["X"]));
  });

  it("variables that cannot be read are unknown (null), never an empty set", async () => {
    const out = await gatherAppExtras(mk({ names: { a1: null } }) as never, apps, "s2");
    expect(out.get("a1")?.envAfter).toBeNull();
    const none = await gatherAppExtras(mk({ noEnv: true }) as never, apps, "s2");
    expect(none.get("a1")?.envAfter).toBeNull();
  });

  it("counts an app's log drains and how many now answer from the target", async () => {
    const d = mk({ drains: [{ appId: "a1", serverId: "s2" }, { appId: "a1", serverId: "s1" }, { appId: "a2", serverId: "s2" }] });
    const out = await gatherAppExtras(d as never, apps, "s2");
    expect(out.get("a1")).toMatchObject({ drainsTotal: 2, drainsOnTarget: 1 });
    expect(out.get("a2")).toMatchObject({ drainsTotal: 1, drainsOnTarget: 1 });
  });

  it("an app with a domain has its uptime monitor checked against that address; one without a domain has none to check", async () => {
    const good = await gatherAppExtras(mk({ monitors: [{ appId: "a1", target: "https://web.example.com" }] }) as never, apps, "s2");
    expect(good.get("a1")?.monitorPointsAtApp).toBe(true);
    expect(good.get("a2")?.monitorPointsAtApp).toBeNull();
    const stale = await gatherAppExtras(mk({ monitors: [{ appId: "a1", target: "https://web.old.sslip.io" }] }) as never, apps, "s2");
    expect(stale.get("a1")?.monitorPointsAtApp).toBe(false);
    const missing = await gatherAppExtras(mk({ monitors: [] }) as never, apps, "s2");
    expect(missing.get("a1")?.monitorPointsAtApp).toBe(false);
  });

  it("a lookup that fails leaves that fact unknown instead of failing the report", async () => {
    const out = await gatherAppExtras(mk({ breakDrains: true, names: { a1: ["A"] } }) as never, apps, "s2");
    expect(out.get("a1")?.drainsTotal).toBeUndefined();
    expect(out.get("a1")?.envAfter).toEqual(envFingerprint(["A"]));
  });
});
