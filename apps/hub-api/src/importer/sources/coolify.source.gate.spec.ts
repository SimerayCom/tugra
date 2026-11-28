import { CoolifySource, type CoolifyClient } from "./coolify.source";
import { planImport } from "../import-planner";

class FakeClient implements CoolifyClient {
  constructor(private routes: Record<string, unknown>) {}
  async get<T>(path: string): Promise<T> {
    if (!(path in this.routes)) throw new Error(`404 ${path}`);
    return this.routes[path] as T;
  }
}

const routes = (app: Record<string, unknown>): Record<string, unknown> => ({
  "/servers": [{ uuid: "srv-a", name: "box", ip: "1.2.3.4" }],
  "/servers/srv-a/resources": [{ uuid: "app-1" }],
  "/applications": [{ uuid: "app-1", name: "admin-panel", build_pack: "dockerimage", docker_registry_image_name: "ghcr.io/acme/admin", docker_registry_image_tag: "1", ports_exposes: "3000", is_http_basic_auth_enabled: true, http_basic_auth_username: "ops", ...app }],
  "/databases": [],
  "/services": [],
  "/projects": [],
});

const gated = async (app: Record<string, unknown>) => (await new CoolifySource(new FakeClient(routes(app))).discover()).apps[0];

describe("a gated app on the API path is moved only when its password can be read", () => {
  it("a token that cannot read sensitive values (no sensitive key on the row): the app is held back, the plan blocks it", async () => {
    const a = await gated({});
    expect(a.basicAuth).toEqual({ users: ["ops"], unreadable: true });
    const item = planImport({ servers: [], apps: [a], databases: [], services: [], volumes: [], warnings: [] } as never, { sourceKind: "coolify" }).items.find((i) => i.kind === "app")!;
    expect(item.risks).toContainEqual(expect.objectContaining({ level: "blocker", code: "app.basicAuth.unreadable" }));
  });

  it("a read:sensitive token (a sensitive key is on the row): the gate is carried and the plan only says so", async () => {
    const a = await gated({ custom_labels: null });
    expect(a.basicAuth).toEqual({ users: ["ops"] });
    const item = planImport({ servers: [], apps: [a], databases: [], services: [], volumes: [], warnings: [] } as never, { sourceKind: "coolify" }).items.find((i) => i.kind === "app")!;
    expect(item.risks.some((r) => r.level === "blocker" && r.code === "app.basicAuth.unreadable")).toBe(false);
    expect(item.risks).toContainEqual(expect.objectContaining({ code: "app.basicAuth.carried" }));
  });

  it("a password on the row itself proves it can be read", async () => {
    expect((await gated({ http_basic_auth_password: "x" })).basicAuth).toEqual({ users: ["ops"] });
  });

  it("an app without a gate is untouched by all of this", async () => {
    expect((await gated({ is_http_basic_auth_enabled: false })).basicAuth).toBeUndefined();
  });
});
