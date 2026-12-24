import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { register, runCertRemove } from "./app-domains";
import { register as registerResources } from "./resources";
import { setProfile } from "../config";

let dir: string;
let out: string[];
const origFetch = globalThis.fetch;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tugra-cli-"));
  process.env.XDG_CONFIG_HOME = dir;
  setProfile("default", { hub: "https://h", token: "tugra_pat_x" });
  out = [];
  jest.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.XDG_CONFIG_HOME;
  globalThis.fetch = origFetch;
  jest.restoreAllMocks();
});

function run(args: string[]) {
  const p = new Command();
  registerResources(p);
  register(p);
  return p.parseAsync(["node", "tugra", ...args]);
}

const app = {
  id: "a1",
  name: "shop",
  domain: "shop.example.com",
  extraDomains: ["one.example.com", "two.example.com"],
  certType: "custom",
  hasCustomCert: true,
  certDomains: ["shop.example.com"],
  certNotAfter: "2027-01-01T00:00:00.000Z",
  webhookSecret: "hook-secret",
};
const rows = [
  { service: "web", hostname: "w.example.com", port: 80 },
  { service: "api", hostname: "api.example.com", port: 3000 },
];

function stub(over: { app?: Partial<typeof app>; rows?: typeof rows } = {}) {
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  const fn = jest.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "PUT" && url.endsWith("/cert")) return json({ domains: ["shop.example.com"], notAfter: "2027-01-01T00:00:00.000Z" });
    if (init?.method !== "GET") return json({ ok: true });
    return json(url.endsWith("/service-domains") ? (over.rows ?? rows) : { ...app, ...over.app });
  });
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}
const writes = (fn: jest.Mock) =>
  fn.mock.calls.filter((c) => c[1]?.method !== "GET").map((c) => ({ method: c[1].method as string, url: c[0] as string, body: c[1].body ? JSON.parse(c[1].body as string) : undefined }));

describe("tugra apps extra-domains", () => {
  it("ls prints one hostname per row, --json the list", async () => {
    stub();
    await run(["apps", "extra-domains", "ls", "a1"]);
    expect(out.join("")).toContain("two.example.com");
    out.length = 0;
    await run(["apps", "extra-domains", "ls", "a1", "--json"]);
    expect(JSON.parse(out.join(""))).toEqual(app.extraDomains);
  });

  it("add keeps the other entries", async () => {
    const fn = stub();
    await run(["apps", "extra-domains", "add", "a1", "Three.Example.com."]);
    expect(writes(fn)).toEqual([{ method: "PUT", url: "https://h/api/v1/apps/a1/extra-domains", body: { domains: ["one.example.com", "two.example.com", "three.example.com"] } }]);
  });

  it("add of a present host writes nothing and says so", async () => {
    const fn = stub();
    await run(["apps", "extra-domains", "add", "a1", "ONE.example.com"]);
    expect(writes(fn)).toEqual([]);
    expect(out.join("")).toMatch(/nothing changed/);
    out.length = 0;
    await run(["apps", "extra-domains", "add", "a1", "one.example.com", "--json"]);
    expect(JSON.parse(out.join(""))).toEqual({ ok: true, changed: false, domains: app.extraDomains });
  });

  it("rm keeps the other entries; an unknown host sends nothing", async () => {
    const fn = stub();
    await run(["apps", "extra-domains", "rm", "a1", "one.example.com"]);
    expect(writes(fn)[0].body).toEqual({ domains: ["two.example.com"] });
    await expect(run(["apps", "extra-domains", "rm", "a1", "two.example.com", "nope.example.com"])).rejects.toThrow(/nope\.example\.com.*nothing changed/);
    expect(writes(fn)).toHaveLength(1);
  });
});

describe("tugra apps service-domains", () => {
  it("ls shows service, hostname and port", async () => {
    stub();
    await run(["apps", "service-domains", "ls", "a1"]);
    expect(out.join("")).toMatch(/api\s+api\.example\.com\s+3000/);
  });

  it("set adds a row and keeps the others", async () => {
    const fn = stub();
    await run(["apps", "service-domains", "set", "a1", "admin", "admin.example.com", "8080"]);
    expect(writes(fn)[0]).toEqual({ method: "PUT", url: "https://h/api/v1/apps/a1/service-domains", body: { domains: [...rows, { service: "admin", hostname: "admin.example.com", port: 8080 }] } });
  });

  it("set replaces the row of the same hostname in place; identical is no change", async () => {
    const fn = stub();
    await run(["apps", "service-domains", "set", "a1", "web", "W.example.com", "8000"]);
    expect(writes(fn)[0].body).toEqual({ domains: [{ service: "web", hostname: "w.example.com", port: 8000 }, rows[1]] });
    await run(["apps", "service-domains", "set", "a1", "api", "api.example.com", "3000"]);
    expect(writes(fn)).toHaveLength(1);
    expect(out.join("")).toMatch(/nothing changed/);
  });

  it("refuses a port that is not a port before contacting the hub", async () => {
    const fn = stub();
    await expect(run(["apps", "service-domains", "set", "a1", "web", "x.example.com", "80a"])).rejects.toThrow(/port/);
    expect(fn).not.toHaveBeenCalled();
  });

  it("rm removes by hostname and keeps the others", async () => {
    const fn = stub();
    await run(["apps", "service-domains", "rm", "a1", "w.example.com"]);
    expect(writes(fn)[0].body).toEqual({ domains: [rows[1]] });
    await expect(run(["apps", "service-domains", "rm", "a1", "nope.example.com"])).rejects.toThrow(/nothing changed/);
  });
});

describe("tugra apps cert", () => {
  const KEY = "-----BEGIN PRIVATE KEY-----\nSECRETKEYBYTES\n-----END PRIVATE KEY-----\n";
  const CERT = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
  const files = () => {
    const cert = path.join(dir, "c.pem");
    const key = path.join(dir, "k.pem");
    fs.writeFileSync(cert, CERT);
    fs.writeFileSync(key, KEY);
    return { cert, key };
  };

  it("show prints the status only", async () => {
    stub();
    await run(["apps", "cert", "show", "a1", "--json"]);
    expect(JSON.parse(out.join(""))).toEqual({ domain: app.domain, certType: "custom", uploaded: true, certDomains: app.certDomains, notAfter: app.certNotAfter });
    out.length = 0;
    await run(["apps", "cert", "show", "a1"]);
    expect(out.join("")).toContain("shop.example.com");
    expect(out.join("")).not.toContain("hook-secret");
  });

  it("upload sends the file contents and never prints the key", async () => {
    const fn = stub();
    const f = files();
    await run(["apps", "cert", "upload", "a1", "--cert", f.cert, "--key", f.key]);
    await run(["apps", "cert", "upload", "a1", "--cert", f.cert, "--key", f.key, "--json"]);
    expect(writes(fn)[0]).toEqual({ method: "PUT", url: "https://h/api/v1/apps/a1/cert", body: { cert: CERT, key: KEY } });
    expect(out.join("")).not.toContain("SECRETKEYBYTES");
  });

  it("a missing file fails before the hub is contacted", async () => {
    const fn = stub();
    const f = files();
    await expect(run(["apps", "cert", "upload", "a1", "--cert", f.cert, "--key", path.join(dir, "gone.pem")])).rejects.toThrow(/--key: cannot read .*gone\.pem/);
    expect(fn).not.toHaveBeenCalled();
  });

  it("a PEM given as the argument is refused without being echoed", async () => {
    const fn = stub();
    const f = files();
    const err = await run(["apps", "cert", "upload", "a1", "--cert", f.cert, "--key", KEY]).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/--key takes a file path/);
    expect(err?.message).not.toContain("SECRETKEYBYTES");
    expect(fn).not.toHaveBeenCalled();
  });

  it("a key pasted as one base64 line is refused without being echoed", async () => {
    const fn = stub();
    const f = files();
    const pasted = "MIGHAgEAMBMG" + "Ab3/".repeat(40);
    const err = await run(["apps", "cert", "upload", "a1", "--cert", f.cert, "--key", pasted]).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/--key takes a file path/);
    expect(err?.message).not.toContain("Ab3/Ab3/");
    expect(fn).not.toHaveBeenCalled();
  });

  it("rm --yes deletes; with nothing uploaded it sends nothing", async () => {
    const fn = stub();
    await run(["apps", "cert", "rm", "a1", "--yes"]);
    expect(writes(fn)).toEqual([{ method: "DELETE", url: "https://h/api/v1/apps/a1/cert", body: undefined }]);
    const none = stub({ app: { certType: "le-http", hasCustomCert: false } });
    await run(["apps", "cert", "rm", "a1"]);
    expect(writes(none)).toEqual([]);
    expect(out.join("")).toMatch(/nothing changed/);
  });

  it("rm asks for the app name; a wrong name or no terminal sends nothing", async () => {
    const client = { getApp: jest.fn().mockResolvedValue(app), clearAppCert: jest.fn().mockResolvedValue({ ok: true }) };
    await expect(runCertRemove({ client, ask: async () => "sho", interactive: true }, "a1", {})).rejects.toThrow(/did not match/);
    await expect(runCertRemove({ client, ask: async () => "shop", interactive: false }, "a1", {})).rejects.toThrow(/--yes/);
    expect(client.clearAppCert).not.toHaveBeenCalled();
    expect(await runCertRemove({ client, ask: async () => "shop", interactive: true }, "a1", {})).toBe(true);
    expect(client.clearAppCert).toHaveBeenCalledWith("a1");
  });
});
