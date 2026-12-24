import { createHash } from "node:crypto";
import { BadRequestException, ForbiddenException, UnprocessableEntityException } from "@nestjs/common";
import { AdoptConversionService } from "./adopt-conversion.service";
import { COMPOSE_BYTES_MARKER, COMPOSE_RENDERED_MARKER, COMPOSE_SHA_MARKER } from "../deploy/compose-render";
import { PREVIEW_ERR_MARKER } from "../deploy/compose-preview";

const ADOPT = {
  v: 1,
  project: "shop",
  workingDir: "/srv/shop",
  files: [{ path: "/srv/shop/docker-compose.yml", sha256: "a".repeat(64), bytes: 120 }],
  services: [],
  adoptedAt: "2026-12-01T00:00:00Z",
};

const RESOLVED = "name: shop\nservices:\n  web:\n    image: nginx:${TAG}\n    environment:\n      API_KEY: literal-secret-123\n    volumes:\n      - {type: volume, source: data, target: /data}\nvolumes:\n  data:\n    name: shop_data\n";

/** What the agent prints for a resolved file (renderedPayloadSteps). */
const payload = (yaml: string): string =>
  [`${COMPOSE_BYTES_MARKER}${Buffer.byteLength(yaml)}`, `${COMPOSE_RENDERED_MARKER}${Buffer.from(yaml).toString("base64")}`, `${COMPOSE_SHA_MARKER}${createHash("sha256").update(yaml).digest("hex")}`].join("\n");

function make(o: { app?: Record<string, unknown> | null; denied?: boolean; output?: string; exitCode?: number } = {}) {
  const app = o.app === undefined ? { id: "a1", serverId: "s1", teamId: "t1", environmentId: "e1", source: "COMPOSE", composeAdopt: ADOPT } : o.app;
  const prisma = {
    application: { findUnique: jest.fn(async () => app) },
    environment: { findUnique: jest.fn(async () => ({ projectId: "p1" })) },
  };
  const access = {
    requirePermission: jest.fn(async () => {
      if (o.denied) throw new ForbiddenException("no");
    }),
    requireResourceAccess: jest.fn(async () => undefined),
  };
  const audits: Array<{ action: string; meta?: Record<string, unknown> }> = [];
  const audit = { log: jest.fn(async (a: { action: string; meta?: Record<string, unknown> }) => void audits.push(a)) };
  const agentWs = {
    sendCommand: jest.fn(async (_s: string, _script: string, _cap: string, _t: number, onChunk?: (c: string) => void) => {
      const output = o.output ?? payload(RESOLVED);
      onChunk?.(output);
      return { exitCode: o.exitCode ?? 0, output };
    }),
  };
  const svc = new AdoptConversionService(prisma as never, access as never, audit as never, agentWs as never, {} as never, {} as never);
  return { svc, agentWs, access, audits };
}

describe("AdoptConversionService.preview", () => {
  it("reads an adopted project's files on its own server (sensitive, apps:config, the project checked) and plans the conversion", async () => {
    const t = make();
    const v = await t.svc.preview("u1", "a1");
    expect(t.access.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config");
    expect(t.access.requireResourceAccess).toHaveBeenCalled();
    expect(t.agentWs.sendCommand.mock.calls[0][0]).toBe("s1");
    expect(t.agentWs.sendCommand.mock.calls[0][1]).toContain("config --no-interpolate");
    expect((t.agentWs.sendCommand.mock.calls[0] as unknown[])[6]).toEqual({ sensitive: true });
    expect(v.plan.volumes).toEqual([{ key: "data", name: "shop_data", external: false }]);
    expect(v.plan.variables).toEqual(["TAG"]);
  });

  it("redacts the literal values the files hold, and the audit carries sizes only", async () => {
    const t = make();
    const v = await t.svc.preview("u1", "a1");
    expect(v.resolvedCompose).not.toContain("literal-secret-123");
    expect(v.redactions).toBe(1);
    expect(t.audits).toEqual([{ actor: "u1", action: "app.compose.adopt_conversion_preview", target: "a1", meta: { bytes: expect.any(Number), blockers: 0 } } as never]);
    expect(JSON.stringify(t.audits)).not.toContain("literal-secret-123");
  });

  it("refuses an app that is not an adopted compose project, and a member without apps:config, before anything runs", async () => {
    for (const app of [{ id: "a1", serverId: "s1", teamId: "t1", environmentId: "e1", source: "COMPOSE", composeAdopt: null }, { id: "a1", serverId: "s1", teamId: "t1", environmentId: "e1", source: "GIT", composeAdopt: ADOPT }]) {
      const t = make({ app });
      await expect(t.svc.preview("u1", "a1")).rejects.toBeInstanceOf(BadRequestException);
      expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
    }
    const d = make({ denied: true });
    await expect(d.svc.preview("u1", "a1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(d.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("a file compose cannot read, or a payload that did not arrive whole, is a 422 that says so", async () => {
    const bad = make({ exitCode: 1, output: `${PREVIEW_ERR_MARKER}${Buffer.from("yaml: line 3: mapping values are not allowed").toString("base64")}` });
    await expect(bad.svc.preview("u1", "a1")).rejects.toBeInstanceOf(UnprocessableEntityException);
    const cut = make({ output: payload(RESOLVED).split("\n").slice(0, 1).join("\n") });
    await expect(cut.svc.preview("u1", "a1")).rejects.toThrow(/could not be read/);
  });
});
