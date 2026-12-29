import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { AiService } from "./ai.service";
import { ApplicationsController } from "./applications.controller";
import { ApplicationsService } from "./applications.service";
import { AnalyzeDeploymentSchema } from "./deployment-analysis";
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

  it("the failure box quotes masked lines for every caller, and only the cause when the values cannot be read", async () => {
    const failed = { row: { failureReason: null, failureEvidence: null, logs: `error: bad ${ENV}` }, serving: "down", rollback: null, noRollback: "no_earlier" };
    const ok = make();
    Object.assign(ok.apps, { deploymentFailureFacts: jest.fn().mockResolvedValue(failed) });
    expect((await ok.service.failure("u1", "app1", "d1")).excerpt).toEqual([{ line: 1, text: `error: bad ${MASK}` }]);
    // a colour code inside a value, or between a name and its value, does not hide it from the mask
    const coloured = `error: \u001b[1mSTRIPE_SECRET_KEY\u001b[0m=sk_live_0123456789abcdef and ${ENV.slice(0, 4)}\u001b[0m${ENV.slice(4)}`;
    Object.assign(ok.apps, { deploymentFailureFacts: jest.fn().mockResolvedValue({ ...failed, row: { ...failed.row, logs: coloured } }) });
    const text = (await ok.service.failure("u1", "app1", "d1")).excerpt[0].text;
    expect(text).toContain("STRIPE_SECRET_KEY=");
    expect(text).not.toMatch(/sk_live|\u001b/);
    expect(text).not.toContain(ENV);
    const broken = make({ envEnc: "garbled" });
    Object.assign(broken.apps, { deploymentFailureFacts: jest.fn().mockResolvedValue({ ...failed, row: { ...failed.row, failureReason: "build_failed" } }) });
    expect(await broken.service.failure("u1", "app1", "d1")).toMatchObject({ code: "build_failed", excerpt: [], serving: "down" });
  });

  it("returns no log text when a value cannot be collected", async () => {
    for (const broken of [{ envEnc: "garbled" }, { buildSecretsEnc: "garbled" }, { gitTokenEnc: "garbled" }]) {
      const { service } = make(broken);
      await expect(service.deployments("u1", "app1")).rejects.toThrow(ServiceUnavailableException);
      await expect(service.deploymentDetail("u1", "app1", "d1")).rejects.toThrow(ServiceUnavailableException);
      await expect(service.archivedDeploymentLog("u1", "app1", "d0")).rejects.toThrow(ServiceUnavailableException);
    }
  });

  describe("the log sent for an AI analysis", () => {
    const realFetch = global.fetch;
    afterEach(() => (global.fetch = realFetch));
    /** The real mask, digest check and AI service against a provider that only notes what it is sent; `row.logs` and `env` can change in between. */
    const world = (logs: string, over: Record<string, unknown> = {}) => {
      const { service, apps, row } = make(over);
      row.logs = logs;
      const provider = jest.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ content: [{ text: "out of memory" }] }) });
      global.fetch = provider as never;
      const env: Record<string, string> = { ANTHROPIC_API_KEY: "sk" };
      const real = Object.assign(Object.create(ApplicationsService.prototype) as object, {
        ai: new AiService({ get: (k: string) => env[k] } as never),
        audit: { log: jest.fn() },
        prisma: { deployment: { findUnique: jest.fn(async () => row) } },
        requireWrite: jest.fn().mockResolvedValue({ id: "app1", name: "web" }),
      }) as unknown as ApplicationsService;
      Object.assign(apps, { analysisPreview: real.analysisPreview.bind(real), analyzeDeployment: real.analyzeDeployment.bind(real) });
      const sent = () => provider.mock.calls.map((c) => (JSON.parse(c[1].body) as { messages: { content: string }[] }).messages[0]!.content);
      return { service, row, env, provider, sent };
    };
    const analysed = async (logs: string) => {
      const w = world(logs);
      const preview = await w.service.analysisPreview("u1", "app1", "d1");
      expect(w.provider).not.toHaveBeenCalled(); // looking sends nothing
      const answer = await w.service.analyze("u1", "app1", "d1", preview.digest);
      return { answer, preview, sent: w.sent() };
    };

    it("hides the app's values and what is only named like a secret; the rest is sent as it is, and as the preview showed it", async () => {
      const { answer, preview, sent } = await analysed(`${LOG}\n\u001b[1mPAYMENT_TOKEN\u001b[0m=made-up-value-77\nnpm ERR! code ENOENT`);
      expect(answer).toEqual({ analysis: "out of memory" });
      expect(sent).toHaveLength(1);
      expect(preview).toMatchObject({ provider: "Anthropic", cut: false });
      expect(Object.keys(preview).sort()).toEqual(["cut", "digest", "model", "provider", "text"]);
      expect(sent[0]).toContain(preview.text);
      for (const s of [...HIDDEN, "made-up-value-77"]) {
        expect(sent[0]).not.toContain(s);
        expect(preview.text).not.toContain(s);
      }
      expect(preview.text).toContain(`PAYMENT_TOKEN=${MASK}`);
      expect(preview.text).toContain("npm ERR! code ENOENT");
    });

    it("masks before the end of the log is taken: a cut between a name and its value shows no part of the value", async () => {
      const value = "made-up-value-0123456789";
      // the end that is sent starts at every place of the assignment in turn
      for (let at = 0; at <= `PAYMENT_TOKEN=${value}`.length; at += 3) {
        const { preview, sent } = await analysed(`start\nPAYMENT_TOKEN=${value}\n${"x".repeat(12_000 - 1 - at)}`);
        expect(preview.cut).toBe(at < 24); // masked, this log is 12 024 - at characters long
        for (let i = 0; i + 4 <= value.length; i++) expect(sent[0]).not.toContain(value.slice(i, i + 4));
      }
    });

    it("sends nothing when what would be sent changed after it was looked at", async () => {
      for (const change of [(w: ReturnType<typeof world>) => { w.row.logs += "\none more line"; }, (w: ReturnType<typeof world>) => { w.env.ANTHROPIC_MODEL = "another-model"; }]) {
        const w = world(LOG);
        const { digest } = await w.service.analysisPreview("u1", "app1", "d1");
        change(w);
        await expect(w.service.analyze("u1", "app1", "d1", digest)).rejects.toBeInstanceOf(ConflictException);
        expect(w.provider).not.toHaveBeenCalled();
        // the new preview can be sent
        const again = await w.service.analysisPreview("u1", "app1", "d1");
        expect(await w.service.analyze("u1", "app1", "d1", again.digest)).toEqual({ analysis: "out of memory" });
      }
    });

    it("shows and sends nothing when a value to hide cannot be loaded, and does not say which", async () => {
      const { service, provider } = world(LOG, { envEnc: "garbled" });
      for (const call of [() => service.analysisPreview("u1", "app1", "d1"), () => service.analyze("u1", "app1", "d1", "a".repeat(64))]) {
        const answer = await (call() as Promise<unknown>).catch((e: unknown) => e);
        expect(answer).toBeInstanceOf(ServiceUnavailableException);
        expect((answer as Error).message).toContain("not sent for analysis");
      }
      expect(provider).not.toHaveBeenCalled();
    });
  });

  it("the digest of an analysis has the form of a preview's", () => {
    for (const body of [{ digest: "" }, { digest: "A".repeat(64) }, { digest: null }]) expect(AnalyzeDeploymentSchema.safeParse(body).success).toBe(false);
    expect(AnalyzeDeploymentSchema.parse({ digest: "a".repeat(64) })).toEqual({ digest: "a".repeat(64) });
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
