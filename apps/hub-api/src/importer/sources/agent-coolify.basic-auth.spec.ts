import { AgentCoolifySource } from "./agent-coolify.source";
import { AgentCoolifyClient } from "./agent-coolify.client";
import { AgentSecretStore } from "./agent-secrets";
import { planImport } from "../import-planner";
import { secretsRead } from "../__fixtures__/agent-secrets.fixture";
import { fakePort } from "../__fixtures__/agent-secrets-port";

/** The agent read with the web app behind HTTP basic auth (user on the row, password sealed). */
function gatedRead(opts: { user?: string | null; passwordPresent?: boolean } = {}) {
  const read = secretsRead();
  const web = read.sections.get("applications")!.find((a) => a.uuid === "app-web")!;
  web.is_http_basic_auth_enabled = true;
  web.http_basic_auth_username = opts.user === undefined ? "gate-user" : opts.user;
  web.http_basic_auth_password_present = opts.passwordPresent ?? true;
  return read;
}

function make(o: { granted?: any; read?: ReturnType<typeof gatedRead>; opened?: Record<string, string> } = {}) {
  const port = fakePort({ granted: o.granted === undefined ? ["env", "shared_env", "db_credentials", "service_compose", "basic_auth"] : o.granted, opened: o.opened ?? { "application:app-web|http_basic_auth_password": "SEALED-gate-pass" } });
  // the real agent answers a class only with the fields of that class: the password belongs to `basic_auth` alone
  const fetchAll = port.fetchEncrypted.bind(port);
  port.fetchEncrypted = async (input) => {
    const res = await fetchAll(input);
    return { ...res, values: res.values.filter((v) => v.field !== "http_basic_auth_password" || input.classes.includes("basic_auth")) };
  };
  const store = new AgentSecretStore(port, "srv-agent", "sess-1", "u1");
  const read = o.read ?? gatedRead();
  const client = new AgentCoolifyClient({ read: async () => read }, "srv-agent", { teamRef: "1" });
  return { port, source: new AgentCoolifySource(client, store) };
}

describe("a gated Coolify app moves with its gate", () => {
  it("the fleet carries the user name only, never the password", async () => {
    const fleet = await make().source.discover();
    const web = fleet.apps.find((a) => a.sourceRef === "app-web")!;
    expect(web.basicAuth).toEqual({ users: ["gate-user"] });
    expect(JSON.stringify(fleet)).not.toContain("SEALED-gate-pass");
  });

  it("fetchBasicAuthCredentials returns the user and the sealed password", async () => {
    const { source, port } = make();
    expect(await source.fetchBasicAuthCredentials("app-web")).toEqual([{ user: "gate-user", password: "SEALED-gate-pass" }]);
    // the password is asked for through its own consent class, only for the gated app
    const call = port.calls.find((c) => c.classes[0] === "basic_auth")!;
    expect(call.refs).toEqual(["application:app-web"]);
  });

  it("an app without a gate answers nothing", async () => {
    const { source } = make();
    expect(await source.fetchBasicAuthCredentials("app-img")).toBeUndefined();
  });

  it("without the consent for basic-auth passwords nothing is read and the plan blocks the app", async () => {
    const m = make({ granted: ["env", "shared_env", "db_credentials", "service_compose"] });
    const fleet = await m.source.discover();
    expect(fleet.apps.find((a) => a.sourceRef === "app-web")!.basicAuth).toEqual({ users: ["gate-user"], unreadable: true });
    expect(await m.source.fetchBasicAuthCredentials("app-web")).toBeUndefined();
    const plan = planImport(fleet, { sourceKind: "coolify" });
    const item = plan.items.find((i) => i.name === "web")!;
    expect(item.risks.some((r) => r.level === "blocker" && r.code === "app.basicAuth.unreadable")).toBe(true);
  });

  it("a gate whose user name is not on the row is held back, never moved public", async () => {
    const fleet = await make({ read: gatedRead({ user: null }) }).source.discover();
    const web = fleet.apps.find((a) => a.sourceRef === "app-web")!;
    expect(web.basicAuth).toEqual({ users: [], unreadable: true });
    const plan = planImport(fleet, { sourceKind: "coolify" });
    expect(plan.items.find((i) => i.name === "web")!.risks.some((r) => r.code === "app.basicAuth.unreadable" && r.level === "blocker")).toBe(true);
  });

  it("with the consent the plan says the gate is carried, and an ungated app has no such line", async () => {
    const fleet = await make().source.discover();
    const plan = planImport(fleet, { sourceKind: "coolify" });
    expect(plan.items.find((i) => i.name === "web")!.risks.some((r) => r.code === "app.basicAuth.carried" && r.level === "info")).toBe(true);
    expect(plan.items.find((i) => i.name === "worker")!.risks.some((r) => r.code.startsWith("app.basicAuth"))).toBe(false);
  });
});
