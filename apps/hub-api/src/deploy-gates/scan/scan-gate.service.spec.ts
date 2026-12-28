import type { ImageCheck } from "../../image-scan/image-check.service";
import { NO_GATE } from "../settings";
import { scanRuleFor } from "../claim";
import { ScanRuleSchema } from "./rule";
import { ScanGateService, type ScanRequest } from "./scan-gate.service";

const ID = `sha256:${"ab".repeat(32)}`;
const SHA = "a".repeat(40);
const CRITICAL = { id: "CVE-1", severity: "critical" as const, pkg: "openssl", version: "1.0", fixed: "2.0" };

function world(o: { app?: object; spec?: object; check?: ImageCheck; exit?: number; output?: string; id?: string; cancelled?: () => boolean } = {}) {
  const sent: { server: string; script: string }[] = [];
  const ws = {
    sendCommand: jest.fn(async (server: string, script: string, _cap: string, _ms: number, _say?: unknown, started?: (id: string) => void) => {
      sent.push({ server, script });
      started?.("req1");
      if (script.includes("TUGRA_BUILT_ID")) return { exitCode: 0, output: `TUGRA_BUILT_ID ${o.id ?? ID}\n` };
      return { exitCode: o.exit ?? 0, output: o.output ?? `TUGRA_COMMIT=${SHA}\n` };
    }),
  };
  const images = { check: jest.fn(async () => o.check ?? { findings: [], gaps: [] }) };
  const prisma = { deployment: { update: jest.fn((a: unknown) => a) }, deploymentGate: { upsert: jest.fn((a: unknown) => a) }, $transaction: jest.fn(async (x: unknown) => x) };
  const app = { id: "a1", source: "GIT", gitUrl: "https://github.com/a/b", serverId: "s1", buildServerId: null, clusterId: null, ...o.app };
  const spec = { id: "a1", source: app.source, gitUrl: app.gitUrl, gitBranch: "main", buildType: "DOCKERFILE", env: {}, containerPort: 80, ...o.spec };
  const said: string[] = [];
  const started = jest.fn();
  const req = { app, dep: { id: "d1", commitSha: null, commitMessage: null }, spec, rule: ScanRuleSchema.parse({}), noCache: false, timeoutMs: 1000, say: (c: string) => void said.push(c), started, cancelled: o.cancelled ?? (() => false) } as unknown as ScanRequest;
  return { svc: new ScanGateService(prisma as never, ws as never, images as never), req, sent, images, prisma, said, started };
}
const dropped = (w: ReturnType<typeof world>) => w.sent.some((c) => c.script.startsWith("docker rmi 'tugra_a1:scan-d1'"));

describe("looking into the image of a deployment", () => {
  it("makes it without starting or pushing it, and pins exactly what was looked at", async () => {
    const w = world({ spec: { registryPush: { auth: { url: "ghcr.io", user: "bot", token: "tok" }, tag: "ghcr.io/o/x:d1" } } });
    const out = await w.svc.look(w.req);
    expect(out).toMatchObject({ stopped: null, commit: { sha: SHA } });
    expect(w.sent[0]!.script).toContain("tugra_a1:scan-d1");
    expect(w.sent[0]!.script).not.toContain("docker push");
    expect(w.images.check).toHaveBeenCalledWith("s1", ID, expect.any(Function), expect.any(Function));
    expect(w.req.spec.checked).toEqual({ version: "scan-d1", imageId: ID, commit: { sha: SHA, message: null } });
    expect(w.req.spec.registryPush).toBeTruthy(); // the deployment itself still pushes it
    expect(w.started).toHaveBeenCalledWith("s1", "req1");
    expect(dropped(w)).toBe(false);
  });

  it("an image that does not pass is dropped, and nothing is left to deploy", async () => {
    const w = world({ check: { findings: [CRITICAL], gaps: [] } });
    const out = await w.svc.look(w.req);
    expect(out.stopped?.stop).toBe("vulnerable");
    expect(out.log).toContain("critical CVE-1 in openssl 1.0, fixed in 2.0");
    expect(w.req.spec.checked).toBeUndefined();
    expect(dropped(w)).toBe(true);
  });

  it("is done on the server that builds", async () => {
    const w = world({ app: { buildServerId: "b1" } });
    await w.svc.look(w.req);
    expect(new Set(w.sent.map((c) => c.server))).toEqual(new Set(["b1"]));
    expect(w.images.check).toHaveBeenCalledWith("b1", ID, expect.any(Function), expect.any(Function));
  });

  it("a stack and an app on a cluster are not judged, and nothing is built for that", async () => {
    for (const app of [{ source: "COMPOSE" }, { clusterId: "c1" }]) {
      const w = world({ app });
      expect((await w.svc.look(w.req)).stopped).toMatchObject({ stop: "not_scanned", gaps: ["unsupported"] });
      expect(w.sent).toEqual([]);
    }
  });

  it("a failed build is a failed deployment, a cancelled one is not judged; both leave no tag", async () => {
    const failed = world({ exit: 1 });
    await expect(failed.svc.look(failed.req)).rejects.toMatchObject({ name: "BuildFailedError", exitCode: 1 });
    const cancelled = world({ cancelled: () => true });
    await expect(cancelled.svc.look(cancelled.req)).rejects.toThrow(/cancelled/);
    for (const w of [failed, cancelled]) {
      expect(w.images.check).not.toHaveBeenCalled();
      expect(dropped(w)).toBe(true);
    }
  });

  it("a long build leaves room in the log for what starts it", async () => {
    const w = world({ output: `TUGRA_COMMIT=${SHA}\n${"step\n".repeat(20_000)}last step` });
    const { log } = await w.svc.look(w.req);
    expect(log.length).toBeLessThan(33 * 1024);
    expect(log).toContain(`TUGRA_COMMIT=${SHA}`);
    expect(log).toContain("last step");
  });

  it("an answer that is not an image id is not used", async () => {
    const w = world({ id: "sha256:abc; reboot" });
    await expect(w.svc.look(w.req)).rejects.toThrow(/could not be found/);
    expect(w.req.spec.checked).toBeUndefined();
  });

  it("is written as every other stop at the gate, with the commit that was built", async () => {
    const w = world({ check: { findings: [CRITICAL], gaps: [] } });
    const out = await w.svc.look(w.req);
    await w.svc.stop(w.req.app, w.req.dep, out, { logs: "log" });
    expect(w.prisma.deployment.update).toHaveBeenCalledWith({ where: { id: "d1" }, data: expect.objectContaining({ status: "CANCELLED", exitCode: -1, logs: "log", commitSha: SHA }) });
    const { create, update } = w.prisma.deploymentGate.upsert.mock.calls[0]![0] as { create: object; update: object };
    expect(create).toMatchObject({ deploymentId: "d1", appId: "a1", commitSha: SHA, commitState: "known", stopped: "vulnerable", scan: { total: 1, findings: [CRITICAL], gaps: [] } });
    expect(update).toMatchObject({ stopped: "vulnerable", toldAt: null, commitSha: SHA });
  });
});

it("a move, a preview and what was started past the gate are not looked at", () => {
  const app = { isPreview: false, deployGate: { ...NO_GATE, scan: {} } };
  const dep = { kind: "DEPLOY", trigger: "manual", pastGate: false };
  expect(scanRuleFor(dep, app)).toEqual({ from: "critical", onlyFixable: false, whenUnknown: "stop", ignore: [] });
  expect(scanRuleFor(dep, { ...app, deployGate: { ...NO_GATE, approval: true } })).toBeNull();
  for (const [d, a] of [[{ ...dep, trigger: "move" }, app], [{ ...dep, pastGate: true }, app], [{ ...dep, kind: "ROLLBACK" }, app], [dep, { ...app, isPreview: true }]] as const) expect(scanRuleFor(d, a)).toBeNull();
});
