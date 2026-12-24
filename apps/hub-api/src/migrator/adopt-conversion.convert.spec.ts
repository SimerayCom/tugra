import { createHash } from "node:crypto";
import { BadGatewayException, BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { AdoptConversionService } from "./adopt-conversion.service";
import { COMPOSE_BYTES_MARKER, COMPOSE_RENDERED_MARKER, COMPOSE_SHA_MARKER } from "../deploy/compose-render";
import { parseComposeAdopt } from "../deploy/compose-adopt";

const ADOPT = {
  v: 1,
  project: "shop",
  workingDir: "/srv/shop",
  files: [{ path: "/srv/shop/docker-compose.yml", sha256: "a".repeat(64), bytes: 120 }],
  services: [],
  adoptedAt: "2026-12-01T00:00:00Z",
};

/** What `config --no-interpolate` resolves for the project: a ${VAR}, an env file, a named volume. */
const RESOLVED =
  "name: shop\nservices:\n  web:\n    image: nginx:${TAG}\n    env_file:\n      - path: /srv/shop/web.env\n        required: true\n    volumes:\n      - {type: volume, source: data, target: /data}\nvolumes:\n  data:\n    name: shop_data\n";

const payload = (yaml: string): string =>
  [`${COMPOSE_BYTES_MARKER}${Buffer.byteLength(yaml)}`, `${COMPOSE_RENDERED_MARKER}${Buffer.from(yaml).toString("base64")}`, `${COMPOSE_SHA_MARKER}${createHash("sha256").update(yaml).digest("hex")}`].join("\n");
const envOut = (files: Array<string | null>): string =>
  files.map((c, i) => (c === null ? `TUGRA_ADOPTENV ${i} missing` : `TUGRA_ADOPTENV ${i} ok ${Buffer.from(c).toString("base64")}`)).join("\n");

function make(o: { downThrows?: boolean; upExit?: number; teardownExit?: number; deployThrows?: boolean; setEnvThrows?: boolean; busyAt?: "record" | "revert"; move?: boolean | "later"; enabled?: boolean; resolved?: string; env?: Array<string | null>; downExit?: number; deployStatus?: string; app?: Record<string, unknown> } = {}) {
  process.env.ADOPT_CONVERT_ENABLED = o.enabled === false ? "false" : "true";
  const app: Record<string, unknown> = { id: "a1", name: "shop", serverId: "s1", teamId: "t1", environmentId: "e1", source: "COMPOSE", composeAdopt: ADOPT, composeAdoptPrev: null, composeNetworks: null, allowPrivilegedDockerOptions: false, composeAdoptConvertingAt: null, status: "RUNNING", envEnc: "before", envMetaEnc: null, ...o.app };
  const events: string[] = [];
  const updates: Array<Record<string, unknown>> = [];
  let locks = 0;
  const prisma: Record<string, unknown> = {
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    $queryRaw: jest.fn(async () => {
      locks++;
      return [{ id: "a1" }];
    }),
    deployment: { count: jest.fn(async () => ((o.busyAt === "record" && locks === 1) || (o.busyAt === "revert" && locks === 2) ? 1 : 0)) },
    appMove: { findFirst: jest.fn(async () => ((o.move === "later" ? locks > 0 : o.move) ? { id: "m1", phase: "COPYING" } : null)) },
    application: {
      findUnique: jest.fn(async () => ({ ...app })),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (data.composeFile) events.push("record");
        else if ("composeAdopt" in data) events.push("restore");
        updates.push(data);
        Object.assign(app, data);
        return app;
      }),
    },
    environment: { findUnique: jest.fn(async () => ({ projectId: "p1" })) },
  };
  const access = { requirePermission: jest.fn(async () => undefined), requireResourceAccess: jest.fn(async () => undefined) };
  const audits: string[] = [];
  const audit = { log: jest.fn(async (a: { action: string }) => void audits.push(a.action)) };
  const agentWs = {
    sendCommand: jest.fn(async (_s: string, script: string, _c: string, _t: number, onChunk?: (c: string) => void) => {
      if (script.includes("config --no-interpolate")) {
        const out = payload(o.resolved ?? RESOLVED);
        onChunk?.(out);
        events.push("read");
        return { exitCode: 0, output: out };
      }
      if (script.includes("TUGRA_ADOPTENV")) {
        events.push("env");
        return { exitCode: 0, output: envOut(o.env ?? ["TAG=1.27\n", "API_KEY=k-1\n"]) };
      }
      if (/ down$/m.test(script) || script.trimEnd().endsWith(" down")) {
        events.push("down");
        if (o.downThrows) throw new Error("agent offline");
        return { exitCode: o.downExit ?? 0, output: "" };
      }
      if (script.includes("up -d")) {
        events.push("up-adopted");
        return { exitCode: o.upExit ?? 0, output: "" };
      }
      if (script.includes("label=com.docker.compose.project=tugra_a1")) {
        events.push("teardown");
        return { exitCode: o.teardownExit ?? 0, output: "" };
      }
      return { exitCode: 1, output: "?" };
    }),
  };
  const apps = {
    setEnv: jest.fn(async () => {
      events.push("env-write");
      if (o.setEnvThrows) throw new BadRequestException("bad variable");
      Object.assign(app, { envEnc: "carried" });
    }),
    deploy: jest.fn(async () => {
      events.push(app.composeAdoptConvertingAt ? "deploy-while-held" : "deploy");
      if (o.deployThrows) throw new Error("hub database went away");
      return { id: "dep1", status: o.deployStatus ?? "SUCCESS" };
    }),
    stop: jest.fn(async () => void events.push("stop")),
  };
  // what the hub would read when it rebuilds the server's drains, and the step it happened after
  const pushes: Array<{ servers: string[]; adopted: boolean; after: string }> = [];
  const drains = { pushForServers: jest.fn(async (servers: string[]) => void pushes.push({ servers, adopted: !!parseComposeAdopt(app.composeAdopt), after: events[events.length - 1] })) };
  const svc = new AdoptConversionService(prisma as never, access as never, audit as never, agentWs as never, apps as never, drains as never);
  return { svc, events, updates, apps, audits, app, access, agentWs, pushes };
}

afterAll(() => {
  delete process.env.ADOPT_CONVERT_ENABLED;
});

describe("AdoptConversionService.convert", () => {
  it("is off unless the hub enables it, and asks for the app's name; nothing runs before either", async () => {
    const off = make({ enabled: false });
    await expect(off.svc.convert("u1", "a1", "shop")).rejects.toBeInstanceOf(NotFoundException);
    expect(off.events).toEqual([]);
    const wrong = make();
    await expect(wrong.svc.convert("u1", "a1", "Shop")).rejects.toBeInstanceOf(BadRequestException);
    expect(wrong.events).toEqual([]);
  });

  it("reads, judges, records, stops the old project (no -v), then deploys; the stored file refers to the carried values", async () => {
    const t = make();
    const r = await t.svc.convert("u1", "a1", "shop");
    expect(r).toEqual({ deploymentId: "dep1", keptVolumes: ["shop_data"] });
    expect(t.events).toEqual(["read", "env", "record", "env-write", "down", "deploy"]);
    const rec = t.updates[0];
    expect(rec.composeKeptVolumes).toEqual(["shop_data"]);
    expect(rec.composeAdoptPrev).toEqual(ADOPT);
    expect(String(rec.composeFile)).toContain("name: shop_data");
    expect(String(rec.composeFile)).toContain("API_KEY: ${API_KEY}");
    expect(String(rec.composeFile)).not.toContain("k-1"); // values live in the encrypted environment only
    expect(t.apps.setEnv).toHaveBeenCalledWith("u1", "a1", { TAG: "1.27", API_KEY: "k-1" }, {});
    expect(t.audits).toContain("app.compose.adopt_converted");
  });

  it("stops before changing anything on two values for one key, a blocker, or what the deploy policy would refuse", async () => {
    const conflict = make({ env: ["API_KEY=a\n", "API_KEY=b\n"] });
    await expect(conflict.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "conversion_env_conflict", keys: ["API_KEY"] } });
    expect(conflict.updates).toEqual([]);
    const built = make({ resolved: "services:\n  web:\n    build:\n      context: /srv/shop\n" });
    await expect(built.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "conversion_blocked" } });
    const bind = make({ resolved: "services:\n  web:\n    image: x\n    volumes:\n      - {type: bind, source: /etc, target: /host-etc}\n", env: [null] });
    await expect(bind.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "conversion_policy" } });
    expect(bind.updates).toEqual([]);
    expect(bind.events).not.toContain("down");
  });

  it("an old project that cannot be stopped: nothing is converted and it runs as before", async () => {
    const t = make({ downExit: 1 });
    await expect(t.svc.convert("u1", "a1", "shop")).rejects.toBeInstanceOf(BadGatewayException);
    expect(t.events).toEqual(["read", "env", "record", "env-write", "down", "restore", "up-adopted"]);
    expect(t.app.composeAdopt).toEqual(ADOPT);
    expect(t.app.composeFile).toBeNull();
  });

  it("a converted app that does not start: Tugra's copy stops and the project runs again from its own files", async () => {
    const t = make({ deployStatus: "FAILED" });
    await expect(t.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "conversion_deploy_failed", deploymentId: "dep1" } });
    expect(t.events.slice(-4)).toEqual(["deploy", "teardown", "restore", "up-adopted"]);
    expect(t.app.composeAdopt).toEqual(ADOPT);
    expect(t.audits).toContain("app.compose.adopt_conversion_reverted");
  });

  it("a cancelled deploy is not a conversion that worked: the project runs again from its own files", async () => {
    const t = make({ deployStatus: "CANCELLED" });
    await expect(t.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "conversion_deploy_failed" } });
    expect(t.events.slice(-4)).toEqual(["deploy", "teardown", "restore", "up-adopted"]);
  });
});

describe("a conversion never leaves two copies on the same volumes, nor an unmarked half state", () => {
  it("holds Tugra's copy from the record until the old project is known to be stopped", async () => {
    const t = make();
    const seen: unknown[] = [];
    const send = t.agentWs.sendCommand.getMockImplementation()!;
    t.agentWs.sendCommand.mockImplementation(async (...a) => {
      if (/ down$/m.test(a[1])) seen.push(t.app.composeAdoptConvertingAt);
      return send(...a);
    });
    await t.svc.convert("u1", "a1", "shop");
    expect(seen).toEqual([expect.any(Date)]);
    expect(t.events).toContain("deploy"); // never "deploy-while-held"
    expect(t.app.composeAdoptConvertingAt).toBeNull();
  });

  it("a failed deploy whose containers cannot be stopped: the old project is NOT started beside them, and the answer says what to do", async () => {
    const t = make({ deployStatus: "FAILED", teardownExit: 1 });
    await expect(t.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "conversion_revert_incomplete", deploymentId: "dep1" } });
    expect(t.events).not.toContain("up-adopted");
    expect(t.app.composeAdopt).not.toEqual(ADOPT); // still the converted app: undo is what finishes it
    expect(t.app.composeAdoptPrev).toEqual(ADOPT);
    expect(t.app.composeAdoptConvertingAt).toBeNull(); // the old project is down: deploying Tugra's copy again is safe
    expect(t.audits).toContain("app.compose.adopt_conversion_revert_incomplete");
  });

  it("a deploy that throws is stopped too before the old project starts, and its error is the answer", async () => {
    const t = make({ deployThrows: true });
    await expect(t.svc.convert("u1", "a1", "shop")).rejects.toThrow("hub database went away");
    expect(t.events.slice(-4)).toEqual(["deploy", "teardown", "restore", "up-adopted"]);
    expect(t.app).toMatchObject({ composeAdopt: ADOPT, status: "RUNNING", envEnc: "before" });
  });

  it("another deploy that took the app after the failed one: nothing is torn down or started under it", async () => {
    const t = make({ deployStatus: "FAILED", busyAt: "revert" });
    await expect(t.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "conversion_revert_incomplete" } });
    expect(t.events).not.toContain("teardown");
    expect(t.events).not.toContain("up-adopted");
  });

  it("the old project does not start again: never 'runs as before', and the app says FAILED", async () => {
    const afterDown = make({ downExit: 1, upExit: 1 });
    await expect(afterDown.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "conversion_restart_failed" } });
    expect(afterDown.app).toMatchObject({ composeAdopt: ADOPT, status: "FAILED", composeAdoptConvertingAt: null });
    const afterDeploy = make({ deployStatus: "FAILED", upExit: 1 });
    await expect(afterDeploy.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "conversion_restart_failed", deploymentId: "dep1" } });
    expect(afterDeploy.app).toMatchObject({ composeAdopt: ADOPT, status: "FAILED" });
  });

  it("an agent lost while stopping the old project: registration and environment are back, and it is started again", async () => {
    const t = make({ downThrows: true });
    await expect(t.svc.convert("u1", "a1", "shop")).rejects.toBeInstanceOf(BadGatewayException);
    expect(t.events.slice(-3)).toEqual(["down", "restore", "up-adopted"]);
    expect(t.app).toMatchObject({ composeAdopt: ADOPT, envEnc: "before", composeAdoptConvertingAt: null });
  });

  it("a refused environment write puts everything back and never stops the old project", async () => {
    const t = make({ setEnvThrows: true });
    await expect(t.svc.convert("u1", "a1", "shop")).rejects.toThrow("bad variable");
    expect(t.events).toEqual(["read", "env", "record", "env-write", "restore"]);
    expect(t.app.composeAdoptConvertingAt).toBeNull();
  });

  it("an active deploy or an app move refuses the conversion before anything changes", async () => {
    const busy = make({ busyAt: "record" });
    await expect(busy.svc.convert("u1", "a1", "shop")).rejects.toBeInstanceOf(ConflictException);
    expect(busy.updates).toEqual([]);
    expect(busy.events).not.toContain("down");
    const moving = make({ move: true });
    await expect(moving.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "app_move_in_progress" } });
    expect(moving.events).toEqual([]);
    // a move that started while the project was being read
    const later = make({ move: "later" });
    await expect(later.svc.convert("u1", "a1", "shop")).rejects.toMatchObject({ response: { code: "app_move_in_progress" } });
    expect(later.updates).toEqual([]);
    expect(later.events).not.toContain("down");
  });

  const converted = { composeAdopt: null, composeAdoptPrev: ADOPT, composeFile: "services: {}\n" };

  it("undo finishes a conversion a hub restart interrupted (held, Tugra's copy never deployed)", async () => {
    const t = make({ app: { ...converted, composeAdoptConvertingAt: new Date(0) } });
    await t.svc.undo("u1", "a1", "shop");
    expect(t.app).toMatchObject({ composeAdopt: ADOPT, composeAdoptPrev: expect.anything(), composeAdoptConvertingAt: null, status: "RUNNING" });
  });

  it("undo that cannot stop Tugra's copy starts nothing and leaves the hold as it was", async () => {
    const t = make({ app: converted, teardownExit: 1 });
    await expect(t.svc.undo("u1", "a1", "shop")).rejects.toBeInstanceOf(BadGatewayException);
    expect(t.events).toEqual(["teardown"]);
    expect(t.app).toMatchObject({ composeAdopt: null, composeAdoptPrev: ADOPT, composeAdoptConvertingAt: null });
    const at = new Date(0);
    const held = make({ app: { ...converted, composeAdoptConvertingAt: at }, teardownExit: 1 });
    await expect(held.svc.undo("u1", "a1", "shop")).rejects.toBeInstanceOf(BadGatewayException);
    expect(held.app.composeAdoptConvertingAt).toBe(at); // the old project may still run: still held
  });

  it("undo waits for no deploy, asks for the deploy permission, and does not run beside a conversion", async () => {
    const busy = make({ app: converted, busyAt: "record" });
    await expect(busy.svc.undo("u1", "a1", "shop")).rejects.toBeInstanceOf(ConflictException);
    expect(busy.events).toEqual([]);
    const t = make({ app: converted });
    const [a, b] = await Promise.allSettled([t.svc.undo("u1", "a1", "shop"), t.svc.undo("u1", "a1", "shop")]);
    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(t.events).toEqual(["teardown", "restore", "up-adopted"]);
    expect(t.access.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:deploy");
  });
});

describe("the server's log drains follow the registration", () => {
  // an adopted stack's service drain selects exact container names; a converted one selects numbered replicas
  it("converted: re-pushed once the old project is down, before the deploy starts the new containers", async () => {
    const t = make();
    await t.svc.convert("u1", "a1", "shop");
    expect(t.pushes).toEqual([{ servers: ["s1"], adopted: false, after: "down" }]);
  });

  it("put back (a stop that fails, a deploy that does not start) and undone: re-pushed as adopted", async () => {
    const stuck = make({ downExit: 1 });
    await expect(stuck.svc.convert("u1", "a1", "shop")).rejects.toBeInstanceOf(BadGatewayException);
    expect(stuck.pushes).toEqual([{ servers: ["s1"], adopted: true, after: "restore" }]);
    const failed = make({ deployStatus: "FAILED" });
    await expect(failed.svc.convert("u1", "a1", "shop")).rejects.toBeInstanceOf(BadGatewayException);
    expect(failed.pushes.at(-1)).toEqual({ servers: ["s1"], adopted: true, after: "restore" });
    const undone = make({ app: { composeAdopt: null, composeAdoptPrev: ADOPT, composeFile: "services: {}\n" } });
    await undone.svc.undo("u1", "a1", "shop");
    expect(undone.pushes).toEqual([{ servers: ["s1"], adopted: true, after: "restore" }]);
  });
});

describe("AdoptConversionService.undo", () => {
  it("stops Tugra's copy, puts the adopted registration back and starts the project from its own files", async () => {
    const t = make({ app: { composeAdopt: null, composeAdoptPrev: ADOPT, composeFile: "services: {}\n" } });
    await t.svc.undo("u1", "a1", "shop");
    expect(t.events).toEqual(["teardown", "restore", "up-adopted"]);
    expect(t.app.composeAdopt).toEqual(ADOPT);
    expect(t.app.composeKeptVolumes).toEqual([]);
  });

  it("refuses an app with no conversion to undo, and a wrong name", async () => {
    await expect(make().svc.undo("u1", "a1", "shop")).rejects.toBeInstanceOf(BadRequestException);
    await expect(make({ app: { composeAdopt: null, composeAdoptPrev: ADOPT } }).svc.undo("u1", "a1", "x")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("the conflict errors are Conflict (409)", () => {
    expect(new ConflictException({}).getStatus()).toBe(409);
  });
});
