/**
 * Every endpoint that returns a deployment row gives back the public fields only (deployment-view.ts PUBLIC_DEPLOYMENT_FIELDS): deploy, the
 * idempotent replay of a deploy, rollback, cancel, the tools, the list and the detail. The lease and recovery columns, the frozen dispatch plan
 * (it carries the deploy's marker nonce and input fingerprint), the input fingerprint, the serving timestamp and the raw config snapshot never
 * leave the hub.
 */
import { ApplicationsController } from "./applications.controller";
import { PUBLIC_DEPLOYMENT_FIELDS, toDeploymentRow, toPublicDeployment } from "./deployment-view";
import { MCP_TOOLS, type McpDeps } from "../mcp/mcp-tools";

const NONCE = "0123456789abcdef0123456789abcdef";
const FP = "f".repeat(64);

/** A row as the database holds it, with every internal column filled and the secret-looking values easy to grep for. */
function rawRow(over: Record<string, unknown> = {}) {
  return {
    id: "d1", appId: "app1", status: "SUCCESS", kind: "DEPLOY", logs: "ok", exitCode: 0, imageTag: "tugra_app1:d1", registryImage: null, imageDigest: null, durationMs: 5,
    runServerId: null, trigger: "manual", noCache: false, requestedBy: "u1", startedAt: new Date(1), commitSha: "a".repeat(40), commitMessage: "msg", treeSha: "b".repeat(40),
    idempotencyKey: "k1", buildPeakBytes: 1, imageBytes: 2, failureReason: null, failureEvidence: null, createdAt: new Date(1),
    // internal
    configSnapshot: { env: { SECRET: "snapshot-secret" } },
    ownerId: "boot-1", heartbeatAt: new Date(2), phase: "DISPATCHED", agentReqId: "dep-d1", agentServerId: "s1", deadlineAt: new Date(3),
    dispatchPlan: { v: 1, markNonce: NONCE, inputFingerprint: FP, runTag: "tugra_app1:d1" },
    inputFingerprint: FP, servedOriginPull: "shared", liveAt: new Date(4), waitReason: { code: "ram" },
    ...over,
  };
}

const INTERNAL = ["configSnapshot", "ownerId", "heartbeatAt", "phase", "agentReqId", "agentServerId", "deadlineAt", "dispatchPlan", "inputFingerprint", "servedOriginPull", "liveAt", "waitReason"];

function expectPublicOnly(out: unknown) {
  expect(out).toBeTruthy();
  const o = out as Record<string, unknown>;
  for (const k of INTERNAL) expect(o).not.toHaveProperty(k);
  for (const k of Object.keys(o)) expect(PUBLIC_DEPLOYMENT_FIELDS as readonly string[]).toContain(k);
  const text = JSON.stringify(o);
  for (const secret of [NONCE, FP, "snapshot-secret", "boot-1", "dep-d1"]) expect(text).not.toContain(secret);
}

describe("deployment rows at the API boundary", () => {
  const user = { userId: "u1", scopes: ["*"] } as never;
  function controller(apps: Record<string, unknown>) {
    return new ApplicationsController(apps as never, {} as never, {} as never, {} as never, {} as never);
  }

  it("deploy returns the public fields only", async () => {
    const c = controller({ deploy: jest.fn().mockResolvedValue(rawRow()) });
    expectPublicOnly(await c.deploy(user, "app1", {} as never, undefined));
  });

  it("the idempotent replay of a deploy (the existing row) returns the public fields only", async () => {
    const c = controller({ deploy: jest.fn().mockResolvedValue(rawRow({ status: "RUNNING", phase: "CLAIMED" })) });
    expectPublicOnly(await c.deploy(user, "app1", {} as never, "client-key"));
  });

  it("rollback returns the public fields only", async () => {
    const c = controller({ rollback: jest.fn().mockResolvedValue(rawRow({ kind: "ROLLBACK" })) });
    expectPublicOnly(await c.rollback(user, "app1", "d1"));
  });

  it("cancel returns the public fields only (the queued path hands back a raw row)", async () => {
    const c = controller({ cancelDeployment: jest.fn().mockResolvedValue(rawRow({ status: "CANCELLED", waitReason: { code: "cap" } })) });
    expectPublicOnly(await c.cancelDeployment(user, "app1", "d1"));
  });

  it("the tools (deploy, cancel, rollback) return the public fields only, without the logs and the commit message", async () => {
    const get = (name: string) => MCP_TOOLS.find((t) => t.name === name)!;
    for (const [name, method] of [["deploy_application", "deploy"], ["cancel_deployment", "cancelDeployment"], ["rollback_application", "rollback"]] as const) {
      const deps = { apps: { [method]: jest.fn().mockResolvedValue(rawRow()) } } as unknown as McpDeps;
      const res = (await get(name).execute(deps, "u1", { id: "app1", deploymentId: "d1" })) as { deployment: Record<string, unknown> };
      expectPublicOnly(res.deployment);
      expect(res.deployment).not.toHaveProperty("logs");
      expect(res.deployment).not.toHaveProperty("commitMessage");
    }
  });

  it("the list and the detail (one mapper) return the public fields only, plus their computed ones", () => {
    const row = toDeploymentRow(rawRow() as never, { isCompose: false, prevSnapshot: null });
    const { configChanges, rollbackable, rollbackPredatesMove, rollout, hasLogs, waitReason, gate, ...columns } = row; // the computed fields are the mapper's own
    void [configChanges, rollbackable, rollbackPredatesMove, rollout, hasLogs, waitReason, gate];
    expectPublicOnly(columns);
    expect(row).toMatchObject({ id: "d1", rollbackable: true, hasLogs: true });
    for (const k of INTERNAL.filter((x) => x !== "waitReason")) expect(row).not.toHaveProperty(k);
    expect(row.waitReason).toBeNull(); // only while queued, in its own shape
    expect(JSON.stringify(row)).not.toContain(NONCE);
    expect(JSON.stringify(row)).not.toContain(FP);
  });

  it("a column added to the table later is not returned until it is put on the allowlist on purpose", () => {
    const out = toPublicDeployment(rawRow({ someFutureInternalColumn: "x" })) as Record<string, unknown>;
    expect(out).not.toHaveProperty("someFutureInternalColumn");
    expect(toPublicDeployment(null)).toBeNull();
    expect(toDeploymentRow(rawRow({ someFutureInternalColumn: "x" }) as never, { isCompose: false, prevSnapshot: null })).not.toHaveProperty("someFutureInternalColumn");
  });
});
