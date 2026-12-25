import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { MCP_TOOLS, type McpDeps } from "./mcp-tools";
import { McpService } from "./mcp.service";

function tool(name: string) {
  const t = MCP_TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}

const rows = [
  { service: "web", hostname: "w.example.com", port: 80 },
  { service: "api", hostname: "api.example.com", port: 3000 },
];
const view = { editable: true, custom: [{ key: "team", value: "core" }, { key: "Env", value: "prod" }], tugra: [], fromDockerOptions: [] };

function mk() {
  const apps = {
    get: jest.fn().mockResolvedValue({ id: "a1", extraDomains: ["one.example.com", "two.example.com"] }),
    setExtraDomains: jest.fn().mockResolvedValue(undefined),
    listServiceDomains: jest.fn().mockResolvedValue(rows),
    setServiceDomains: jest.fn().mockResolvedValue(undefined),
    getAppLabels: jest.fn().mockResolvedValue(view),
    setCustomLabels: jest.fn().mockResolvedValue(undefined),
  };
  const run = (name: string, args: Record<string, unknown>) => tool(name).execute({ apps } as unknown as McpDeps, "u1", args);
  return { apps, run };
}

const SETTERS: [string, Record<string, unknown>][] = [
  ["set_app_extra_domains", { id: "a1", add: ["x.example.com"] }],
  ["set_app_service_domains", { id: "a1", remove: ["w.example.com"] }],
  ["set_app_labels", { id: "a1", set: { a: "1" } }],
];

describe("MCP app domain + label tools", () => {
  it("carry the scope of their REST routes", () => {
    expect(tool("list_app_service_domains").scope).toBe("read");
    expect(tool("get_app_labels").scope).toBe("read:secrets");
    for (const [name] of SETTERS) expect(tool(name).scope).toBe("write");
  });

  it("no tool uploads a certificate or takes a private key", () => {
    for (const t of MCP_TOOLS) expect(JSON.stringify(t.inputSchema)).not.toMatch(/"(key|cert)Pem"|privateKey/i);
    expect(MCP_TOOLS.filter((t) => /cert/.test(t.name))).toEqual([]);
  });

  it("set_app_extra_domains adds and removes, keeping the other entries", async () => {
    const { apps, run } = mk();
    const res = await run("set_app_extra_domains", { id: "a1", add: ["Three.Example.com."], remove: ["ONE.example.com"] });
    expect(apps.setExtraDomains).toHaveBeenCalledWith("u1", "a1", ["two.example.com", "three.example.com"]);
    expect(res).toMatchObject({ ok: true, changed: true, domains: ["two.example.com", "three.example.com"] });
  });

  it("set_app_extra_domains writes nothing when nothing changes, and applies the route's hostname rules", async () => {
    const { apps, run } = mk();
    expect(await run("set_app_extra_domains", { id: "a1", add: ["one.example.com"], remove: ["nope.example.com"] })).toMatchObject({ changed: false });
    await expect(run("set_app_extra_domains", { id: "a1", add: ["a`) || Host(`b.com"] })).rejects.toThrow(/invalid arguments/);
    await expect(run("set_app_extra_domains", { id: "a1", add: Array.from({ length: 11 }, (_, i) => `h${i}.example.com`) })).rejects.toThrow(/at most 10/);
    await expect(run("set_app_extra_domains", { id: "a1" })).rejects.toThrow(/add.*remove/);
    expect(apps.setExtraDomains).not.toHaveBeenCalled();
  });

  it("list_app_service_domains passes through; set upserts by hostname and keeps the rest", async () => {
    const { apps, run } = mk();
    expect(await run("list_app_service_domains", { id: "a1" })).toEqual({ serviceDomains: rows });
    expect(apps.listServiceDomains).toHaveBeenCalledWith("u1", "a1");
    await run("set_app_service_domains", { id: "a1", set: [{ service: "web", hostname: "W.example.com", port: 8000 }, { service: "admin", hostname: "admin.example.com", port: 81 }] });
    expect(apps.setServiceDomains).toHaveBeenCalledWith("u1", "a1", [{ service: "web", hostname: "w.example.com", port: 8000 }, rows[1], { service: "admin", hostname: "admin.example.com", port: 81 }]);
    apps.setServiceDomains.mockClear();
    expect(await run("set_app_service_domains", { id: "a1", set: [rows[0]] })).toMatchObject({ changed: false });
    await expect(run("set_app_service_domains", { id: "a1", set: [{ service: "a b", hostname: "x.example.com", port: 1 }] })).rejects.toThrow(/invalid compose service name/);
    expect(apps.setServiceDomains).not.toHaveBeenCalled();
  });

  it("set_app_labels merges case-insensitively, removes by key and never returns values", async () => {
    const { apps, run } = mk();
    const res = await run("set_app_labels", { id: "a1", set: { env: "staging-value" }, remove: ["TEAM"] });
    expect(apps.setCustomLabels).toHaveBeenCalledWith("u1", "a1", { labels: { env: "staging-value" } });
    expect(res).toEqual({ ok: true, action: "set_app_labels", changed: true, keys: ["env"] });
    apps.setCustomLabels.mockClear();
    expect(await run("set_app_labels", { id: "a1", remove: ["nope"] })).toMatchObject({ changed: false });
    expect(apps.setCustomLabels).not.toHaveBeenCalled();
    expect(await run("get_app_labels", { id: "a1" })).toEqual(view);
  });

  it("set_app_labels answers the same whatever a label held before", async () => {
    const { apps, run } = mk();
    const answers = [];
    for (const team of ["core", "other"]) answers.push(await run("set_app_labels", { id: "a1", set: { team } }));
    expect(answers[0]).toEqual(answers[1]);
    expect(apps.setCustomLabels).toHaveBeenCalledTimes(2);
    apps.setCustomLabels.mockRejectedValue(new Error("a deploy is running"));
    for (const team of ["core", "other"]) await expect(run("set_app_labels", { id: "a1", set: { team } })).rejects.toThrow("a deploy is running");
  });

  it.each([
    ["no permission", new ForbiddenException("you do not have the apps:config permission")],
    ["another team's app", new NotFoundException("application not found")],
  ])("%s: the service refusal surfaces and nothing is written", async (_what, refusal) => {
    const { apps, run } = mk();
    for (const f of [apps.get, apps.listServiceDomains, apps.getAppLabels]) f.mockRejectedValue(refusal);
    for (const [name, args] of [...SETTERS, ["list_app_service_domains", { id: "a1" }], ["get_app_labels", { id: "a1" }]] as const) {
      await expect(run(name, args)).rejects.toBe(refusal);
    }
    expect(apps.setExtraDomains).not.toHaveBeenCalled();
    expect(apps.setServiceDomains).not.toHaveBeenCalled();
    expect(apps.setCustomLabels).not.toHaveBeenCalled();
  });

  it("label values are not written to the audit log, and a read token cannot call the setters", async () => {
    const log = jest.fn().mockResolvedValue(undefined);
    const { apps } = mk();
    const svc = Object.create(McpService.prototype) as McpService;
    Object.assign(svc, { deps: { apps }, tools: MCP_TOOLS, audit: { log }, logger: { warn: jest.fn() } });
    const call = (scopes: string[]) => svc.handle({ userId: "u1", scopes }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_app_labels", arguments: { id: "a1", set: { token: "s3cr3t" } } } });
    expect(await call(["read"])).toMatchObject({ error: { code: -32001 } });
    expect(apps.setCustomLabels).not.toHaveBeenCalled();
    await call(["write"]);
    expect(apps.setCustomLabels).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain("s3cr3t");
  });
});
