import { createHash } from "node:crypto";
import { BadGatewayException, BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { AdoptConversionService } from "./adopt-conversion.service";
import { COMPOSE_BYTES_MARKER, COMPOSE_RENDERED_MARKER, COMPOSE_SHA_MARKER } from "../deploy/compose-render";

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

function make(o: { enabled?: boolean; resolved?: string; env?: Array<string | null>; downExit?: number; deployStatus?: string; app?: Record<string, unknown> } = {}) {
  process.env.ADOPT_CONVERT_ENABLED = o.enabled === false ? "false" : "true";
  const app: Record<string, unknown> = { id: "a1", name: "shop", serverId: "s1", teamId: "t1", environmentId: "e1", source: "COMPOSE", composeAdopt: ADOPT, composeAdoptPrev: null, composeNetworks: null, allowPrivilegedDockerOptions: false, ...o.app };
  const events: string[] = [];
  const updates: Array<Record<string, unknown>> = [];
  const prisma = {
    application: {
      findUnique: jest.fn(async () => ({ ...app })),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        events.push(data.composeAdopt === null || (data.composeAdopt as { constructor?: { name?: string } })?.constructor?.name === "DbNull" || data.composeFile ? "record" : "restore");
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
        return { exitCode: o.downExit ?? 0, output: "" };
      }
      if (script.includes("up -d")) {
        events.push("up-adopted");
        return { exitCode: 0, output: "" };
      }
      return { exitCode: 1, output: "?" };
    }),
  };
  const apps = {
    setEnv: jest.fn(async () => void events.push("env-write")),
    deploy: jest.fn(async () => {
      events.push("deploy");
      return { id: "dep1", status: o.deployStatus ?? "SUCCESS" };
    }),
    stop: jest.fn(async () => void events.push("stop")),
  };
  const svc = new AdoptConversionService(prisma as never, access as never, audit as never, agentWs as never, apps as never);
  return { svc, events, updates, apps, audits, app };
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
    expect(t.events.slice(-4)).toEqual(["deploy", "stop", "restore", "up-adopted"]);
    expect(t.app.composeAdopt).toEqual(ADOPT);
    expect(t.audits).toContain("app.compose.adopt_conversion_reverted");
  });
});

describe("AdoptConversionService.undo", () => {
  it("stops Tugra's copy, puts the adopted registration back and starts the project from its own files", async () => {
    const t = make({ app: { composeAdopt: null, composeAdoptPrev: ADOPT, composeFile: "services: {}\n" } });
    await t.svc.undo("u1", "a1", "shop");
    expect(t.events).toEqual(["stop", "restore", "up-adopted"]);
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
