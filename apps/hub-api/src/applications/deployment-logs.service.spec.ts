import { ServiceUnavailableException } from "@nestjs/common";
import { ApplicationsController } from "./applications.controller";
import { DeploymentLogsService } from "./deployment-logs.service";
import { MASK } from "./log-mask";

const ENV = "env-secret-value-1";
const SHARED = "shared-secret-value";
const OLD = "rotated-secret-value";
const ARG = "build-arg-secret-value";
const DB = "postgres://app:dbpassw0rd@db:5432/shop";
const LOG = `${ENV} ${SHARED} ${OLD} ${ARG} dbpassw0rd\nBearer abcdefghij123456`;

/** Ciphertext here is `enc:<plain>`; anything else cannot be decrypted. */
const crypto = {
  decrypt: (s: string) => {
    if (!s.startsWith("enc:")) throw new Error("bad ciphertext");
    return s.slice(4);
  },
};

function make(over: Record<string, unknown> = {}) {
  const app = { id: "app1", teamId: "t1", environmentId: "e1", envEnc: `enc:${JSON.stringify({ A: ENV })}`, buildArgsEnc: `enc:${JSON.stringify({ B: ARG })}`, ...over };
  const none = { findMany: jest.fn().mockResolvedValue([]) };
  const prisma = {
    application: { findUnique: jest.fn().mockResolvedValue(app) },
    sharedVariable: { findMany: jest.fn().mockResolvedValue([{ key: "S", valueEnc: `enc:${SHARED}` }]) },
    projectVariable: none,
    environmentVariable: none,
    appRunSecrets: { findUnique: jest.fn().mockResolvedValue({ valuesEnc: `enc:${JSON.stringify([{ value: OLD, at: new Date().toISOString() }])}` }) },
  };
  const row = { id: "d1", appId: "app1", status: "FAILED", exitCode: 1, logs: LOG, commitMessage: `add ${ENV}`, configChanges: [] };
  const apps = {
    deployments: jest.fn().mockResolvedValue([row]),
    deploymentDetail: jest.fn().mockResolvedValue(row),
    archivedDeploymentLog: jest.fn().mockResolvedValue({ log: `half-${ENV.slice(5)}\n${ENV}`, logCut: true }),
  };
  const dbLinks = { resolveLinkedEnv: jest.fn().mockResolvedValue({ DATABASE_URL: DB }) };
  const secretRefs = { resolveSecretEnv: jest.fn().mockResolvedValue({}) };
  const service = new DeploymentLogsService(apps as never, prisma as never, crypto as never, dbLinks as never, secretRefs as never);
  return { service, apps, row };
}

const HIDDEN = [ENV, SHARED, OLD, ARG, "dbpassw0rd", "abcdefghij123456"];

describe("deployment logs for a token without read:secrets", () => {
  it("hides every known value in the list, the detail and a kept log", async () => {
    const { service } = make();
    for (const out of [await service.deployments("u1", "app1"), await service.deploymentDetail("u1", "app1", "d1"), await service.archivedDeploymentLog("u1", "app1", "d0")]) {
      const text = JSON.stringify(out);
      for (const s of HIDDEN) expect(text).not.toContain(s);
      expect(text).toContain(MASK);
    }
    // the beginning of a cut kept log may be the end of a secret
    expect((await service.archivedDeploymentLog("u1", "app1", "d0")).log).toBe(MASK);
  });

  it("returns no log text when a value cannot be collected", async () => {
    for (const broken of [{ envEnc: "garbled" }, { buildSecretsEnc: "garbled" }, { gitTokenEnc: "garbled" }]) {
      const { service } = make(broken);
      await expect(service.deployments("u1", "app1")).rejects.toThrow(ServiceUnavailableException);
      await expect(service.deploymentDetail("u1", "app1", "d1")).rejects.toThrow(ServiceUnavailableException);
      await expect(service.archivedDeploymentLog("u1", "app1", "d0")).rejects.toThrow(ServiceUnavailableException);
    }
  });

  it("checks the permission before anything is read", async () => {
    const { service, apps } = make({ envEnc: "garbled" });
    apps.deploymentDetail.mockRejectedValue(new Error("not allowed"));
    await expect(service.deploymentDetail("u2", "app1", "d1")).rejects.toThrow("not allowed");
  });

  it("the tail is bounded, masked when asked and raw otherwise", async () => {
    const { service, row } = make();
    expect((await service.tail("u1", "app1", "d1", 1, { mask: true })).lines).toEqual([`Bearer ${MASK}`]);
    expect((await service.tail("u1", "app1", "d1", 200, { mask: false })).lines).toEqual(row.logs.split("\n"));
  });

  it("the controller keeps the raw answer for read:secrets and a browser session, and masks for read:logs alone", async () => {
    const { service, apps, row } = make();
    const controller = new ApplicationsController(apps as never, {} as never, {} as never, {} as never, service);
    for (const scopes of [["*"], ["read:secrets"], ["admin"]]) {
      expect(await controller.deploymentDetail({ userId: "u1", scopes } as never, "app1", "d1")).toBe(row);
    }
    const masked = await controller.deploymentDetail({ userId: "u1", scopes: ["read:logs"] } as never, "app1", "d1");
    expect(JSON.stringify(masked)).not.toContain(ENV);
  });

  it("a deploy, rollback and cancel answer the same way, and stay a success when a value cannot be loaded", async () => {
    const act = async (over: Record<string, unknown>, scopes: string[]) => {
      const { service, apps, row } = make(over);
      const done = jest.fn().mockResolvedValue(row);
      const controller = new ApplicationsController({ ...apps, deploy: done, rollback: done, cancelDeployment: done } as never, {} as never, {} as never, {} as never, service);
      const user = { userId: "u1", scopes } as never;
      return Promise.all([controller.deploy(user, "app1", {} as never), controller.rollback(user, "app1", "d1"), controller.cancelDeployment(user, "app1", "d1")]);
    };
    for (const out of await act({}, ["deploy"])) {
      expect(out).toMatchObject({ id: "d1", status: "FAILED" });
      for (const s of HIDDEN) expect(JSON.stringify(out)).not.toContain(s);
      expect(out!.logs).toContain(MASK);
    }
    for (const out of await act({ envEnc: "garbled" }, ["deploy"])) expect(out).toMatchObject({ id: "d1", logs: null, commitMessage: null });
    for (const out of await act({}, ["*"])) expect(out!.logs).toBe(LOG);
  });
});
