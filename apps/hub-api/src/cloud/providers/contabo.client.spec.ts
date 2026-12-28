import { OrderOutcomeUnknownError } from "./cloud-provider.interface";
import { ContaboApiClient, ContaboApiError, parseLogin } from "./contabo.client";

const LOGIN = { clientId: "INT-1", clientSecret: "cl-secret", apiUser: "ops@example.com", apiPassword: "pw&=+ 1" };
const CRED = JSON.stringify(LOGIN);
const instance = (over: object = {}) => ({ instanceId: 100, name: "vmi100", displayName: "", status: "running", ipConfig: { v4: { ip: "203.0.113.10" }, v6: { ip: "2001:db8::1" } }, ...over });

type Answer = { status?: number; body?: unknown } | Error;
/** Answers sign-ins and API calls in order; the last answer of each repeats. */
function serve(api: Answer[], signIns: Answer[] = [{ body: { access_token: "at-1", expires_in: 300 } }]) {
  const calls: { method: string; url: string; headers: Record<string, string>; body?: string }[] = [];
  const next = (list: Answer[]) => (list.length > 1 ? list.shift()! : list[0]);
  global.fetch = jest.fn(async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ url, ...init });
    const a = next(url.startsWith("https://auth.contabo.com/") ? signIns : api);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200 });
  }) as never;
  return { calls, auth: () => calls.filter((c) => c.url.startsWith("https://auth.")), api: () => calls.filter((c) => c.url.startsWith("https://api.")) };
}

describe("ContaboApiClient", () => {
  const original = global.fetch;
  afterEach(() => {
    global.fetch = original;
    jest.restoreAllMocks();
  });

  it("trades the login for a token once and sends it, with a request id, on every call", async () => {
    const s = serve([{ body: { data: [instance()] } }]);
    const c = new ContaboApiClient();
    await Promise.all([c.getServerState(CRED, "100"), c.getServerState(CRED, "100")]);
    await c.getServerState(CRED, "100");
    expect(s.auth()).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(s.auth()[0].body))).toEqual({ client_id: "INT-1", client_secret: "cl-secret", username: "ops@example.com", password: "pw&=+ 1", grant_type: "password" });
    expect(s.api()).toHaveLength(3);
    for (const r of s.api()) {
      expect(r.url).toBe("https://api.contabo.com/v1/compute/instances/100");
      expect(r.headers.authorization).toBe("Bearer at-1");
      expect(r.headers["x-request-id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    }
    await c.getServerState(JSON.stringify({ ...LOGIN, clientId: "INT-2" }), "100"); // another account never gets this one's token
    expect(s.auth()).toHaveLength(2);
  });

  it("signs in again when the token has run out, by the clock or by Contabo's word", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const s = serve([{ body: { data: [instance()] } }]);
    const c = new ContaboApiClient();
    await c.getServerState(CRED, "100");
    now.mockReturnValue(1_000_000 + 271_000); // 300 s less the margin
    await c.getServerState(CRED, "100");
    expect(s.auth()).toHaveLength(2);

    const again = serve([{ status: 401 }, { body: {} }]);
    await expect(new ContaboApiClient().power(CRED, "100", "power_on")).resolves.toMatchObject({ command: "start" });
    expect([again.auth().length, again.api().length]).toEqual([2, 2]);

    const refused = serve([{ status: 401 }]);
    await expect(new ContaboApiClient().power(CRED, "100", "power_on")).rejects.toMatchObject({ status: 401 });
    expect(refused.api()).toHaveLength(2); // and no further
  });

  it("verifies the login against Contabo, not against a kept token", async () => {
    const s = serve([{ body: { data: [] } }], [{ body: { access_token: "a", expires_in: 300 } }, { status: 401, body: { error: "invalid_grant" } }, { status: 503 }]);
    const c = new ContaboApiClient();
    expect(await c.verifyToken(CRED)).toEqual({ valid: true });
    expect(await c.verifyToken(CRED)).toEqual({ valid: false });
    await expect(c.verifyToken(CRED)).rejects.toMatchObject({ status: 503 }); // down is not wrong
    expect(await c.verifyToken("not json")).toEqual({ valid: false });
    expect(await c.verifyToken(JSON.stringify({ ...LOGIN, apiPassword: "" }))).toEqual({ valid: false });
    expect(s.auth()).toHaveLength(3);
  });

  it("reads every page of servers, in the panel's words", async () => {
    const s = serve([
      { body: { data: [instance({ displayName: "shop" }), instance({ instanceId: 101, status: "stopped", ipConfig: null })], _pagination: { totalPages: 2 } } },
      { body: { data: [instance({ instanceId: 102, status: "rescue" }), instance({ instanceId: 103, status: "pending_payment" }), instance({ instanceId: 104, status: "installing" }), {}], _pagination: { totalPages: 2 } } },
    ]);
    const list = await new ContaboApiClient().listServers(CRED);
    expect(list.map((x) => [x.providerServerId, x.name, x.status, x.rescueEnabled])).toEqual([
      ["100", "shop", "running", false], ["101", "vmi100", "off", false], ["102", "vmi100", "running", true], ["103", "vmi100", "pending_payment", false], ["104", "vmi100", "initializing", false],
    ]);
    expect(list[0]).toMatchObject({ publicIpv4: "203.0.113.10", publicIpv6: "2001:db8::1" });
    expect(list[1]).toMatchObject({ publicIpv4: null, publicIpv6: null });
    expect(s.api().map((r) => new URL(r.url).search)).toEqual(["?page=1&size=100", "?page=2&size=100"]);
  });

  it.each([["power_on", "start"], ["power_off", "stop"], ["reboot", "restart"], ["shutdown", "shutdown"]] as const)("%s is Contabo's %s", async (action, word) => {
    const s = serve([{ status: 201, body: { data: [{ action: word }] } }]);
    await new ContaboApiClient().power(CRED, "100", action);
    expect(s.api().map((r) => [r.method, new URL(r.url).pathname])).toEqual([["POST", `/v1/compute/instances/100/actions/${word}`]]);
  });

  it("an action that got no answer is not sent twice, and an odd id never reaches the URL", async () => {
    const s = serve([new Error("socket hang up cl-secret")]);
    await expect(new ContaboApiClient().power(CRED, "100", "reboot")).rejects.toMatchObject({ status: 0, message: "contabo api unreachable" });
    expect(s.api()).toHaveLength(1);
    for (const id of ["1/../2", "", "0", "a"]) await expect(new ContaboApiClient().power(CRED, id, "reboot")).rejects.toMatchObject({ status: 422 });
    expect(s.api()).toHaveLength(1);
  });

  it("a failed sign-in is not kept, and says that nothing was sent", async () => {
    const aborted = jest.spyOn(AbortSignal.prototype, "aborted", "get").mockReturnValue(true);
    const s = serve([{ body: { data: [instance()] } }], [new Error("timeout"), { body: { access_token: "at-2", expires_in: 300 } }]);
    const c = new ContaboApiClient();
    await expect(c.power(CRED, "100", "reboot")).rejects.toMatchObject({ status: 0, timedOut: false });
    expect(s.api()).toHaveLength(0);
    aborted.mockRestore();
    await expect(c.getServerState(CRED, "100")).resolves.toMatchObject({ providerServerId: "100" });
    expect(s.auth()).toHaveLength(2);
  });

  it("passes on what Contabo says, without the login or the token", async () => {
    serve([{ status: 409, body: { message: "busy at-1 cl-secret pw&=+ 1" } }]);
    const e = await new ContaboApiClient().power(CRED, "100", "reboot").catch((x: ContaboApiError) => x);
    expect(e).toMatchObject({ status: 409, message: "contabo: busy [redacted] [redacted] [redacted]" });
  });

  it("reads only a complete login", () => {
    expect(parseLogin(CRED)).toEqual(LOGIN);
    for (const bad of ["", "null", "[]", "{}", JSON.stringify({ ...LOGIN, clientId: 7 })]) expect(parseLogin(bad)).toBeNull();
  });
});

describe("ContaboApiClient orders", () => {
  const original = global.fetch;
  afterEach(() => {
    global.fetch = original;
  });
  const opts = { name: "web", location: "eu", serverType: "cloud-vps-4", image: "ubuntu-24.04", userData: "#!/bin/sh\necho hi" };
  const images = { body: { data: [{ imageId: "img-1", name: "ubuntu-22.04" }, { imageId: "img-2", name: "Ubuntu-24.04" }] } };

  it("orders the plan for the shortest contract, with the id of Contabo's own image", async () => {
    const s = serve([images, { status: 201, body: { data: [{ instanceId: 777, status: "provisioning" }] } }]);
    expect(await new ContaboApiClient().createServer(CRED, opts)).toEqual({ providerServerId: "777", publicIp: null, publicIpv6: null });
    expect(new URL(s.api()[0].url).search).toBe("?page=1&size=100&standardImage=true");
    expect([s.api()[1].method, new URL(s.api()[1].url).pathname, JSON.parse(s.api()[1].body!)]).toEqual([
      "POST", "/v1/compute/instances", { productId: "V153", region: "EU", imageId: "img-2", period: 1, displayName: "web", userData: opts.userData },
    ]);
  });

  it("orders nothing when the plan, the place or the image is not known", async () => {
    const s = serve([{ body: { data: [] } }]);
    const c = new ContaboApiClient();
    for (const bad of [{ serverType: "cx22" }, { location: "moon" }, { image: "windows" }, {}]) await expect(c.createServer(CRED, { ...opts, ...bad })).rejects.toBeInstanceOf(ContaboApiError);
    expect(s.api().filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it.each([["no answer", new Error("socket hang up")], ["a server error", { status: 502 }], ["an answer without a number", { status: 201, body: { data: [] } }]] as const)("%s: the outcome is unknown, and the order is not sent again", async (_n, answer) => {
    const s = serve([images, answer as Answer]);
    await expect(new ContaboApiClient().createServer(CRED, opts)).rejects.toBeInstanceOf(OrderOutcomeUnknownError);
    expect(s.api().filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("a refusal is a refusal", async () => {
    serve([images, { status: 402, body: { message: "payment method missing" } }]);
    await expect(new ContaboApiClient().createServer(CRED, opts)).rejects.toMatchObject({ status: 402, message: "contabo: payment method missing" });
  });
});

describe("ContaboApiClient snapshots, firewalls and upgrade offers", () => {
  const FW = "b943b25a-c8b5-4570-9135-4bbaa7615b81";
  const original = global.fetch;
  afterEach(() => {
    global.fetch = original;
  });
  const sent = (s: ReturnType<typeof serve>) => s.api().map((r) => [r.method, r.url.replace("https://api.contabo.com/v1", ""), r.body === undefined ? undefined : JSON.parse(r.body)]);

  it("lists, creates, rolls back and deletes snapshots at the documented paths", async () => {
    const snap = { snapshotId: "snap1628603855", name: "before upgrade", description: "d", createdDate: "2026-01-02T03:04:05.000Z", autoDeleteDate: "2026-02-01T00:00:00.000Z", imageName: "ubuntu-24.04" };
    const s = serve([{ body: { data: [snap, { name: "no id" }] } }]);
    const c = new ContaboApiClient();
    expect(await c.listSnapshots(CRED, "100")).toEqual([
      { id: "snap1628603855", name: "before upgrade", description: "d", createdAt: "2026-01-02T03:04:05.000Z", autoDeleteAt: "2026-02-01T00:00:00.000Z", imageName: "ubuntu-24.04" },
    ]);
    await c.createSnapshot(CRED, "100", "nightly");
    await c.rollbackSnapshot(CRED, "100", "snap1628603855");
    await c.deleteSnapshot(CRED, "100", "snap1628603855");
    expect(sent(s)).toEqual([
      ["GET", "/compute/instances/100/snapshots?page=1&size=100", undefined],
      ["POST", "/compute/instances/100/snapshots", { name: "nightly" }],
      ["POST", "/compute/instances/100/snapshots/snap1628603855/rollback", {}],
      ["DELETE", "/compute/instances/100/snapshots/snap1628603855", undefined],
    ]);
  });

  it("an odd snapshot or firewall id never reaches the URL", async () => {
    const s = serve([{ body: {} }]);
    const c = new ContaboApiClient();
    for (const bad of ["", "..", "a/b", "a?x=1", "a%2F"]) await expect(c.rollbackSnapshot(CRED, "100", bad)).rejects.toMatchObject({ status: 422 });
    for (const bad of ["preset-rules", "audits", "..", `${FW}/x`]) await expect(c.assignFirewall(CRED, bad, "100")).rejects.toMatchObject({ status: 422 });
    expect(s.api()).toHaveLength(0);
  });

  it("reads a firewall's rules defensively and assigns and unassigns the server", async () => {
    const s = serve([
      { body: { data: [{ firewallId: FW, name: "web", status: "active", instances: [{ instanceId: 100 }, {}], rules: { inbound: [{ protocol: "TCP", destPorts: ["22", 5], srcCidr: { ipv4: ["AnyIPv4"] }, action: "accept", status: "active", displayName: "ssh" }, {}] } }] } },
    ]);
    const c = new ContaboApiClient();
    expect(await c.getFirewall(CRED, FW)).toEqual({
      id: FW,
      name: "web",
      description: "",
      active: true,
      serverIds: ["100"],
      rules: [
        { name: "ssh", protocol: "tcp", ports: ["22"], sources: ["AnyIPv4"], action: "accept", active: true },
        { name: "", protocol: "unknown", ports: [], sources: [], action: "", active: false },
      ],
    });
    await c.assignFirewall(CRED, FW, "100");
    await c.unassignFirewall(CRED, FW, "100");
    expect(sent(s).slice(1)).toEqual([
      ["POST", `/firewalls/${FW}/instances/100`, undefined],
      ["DELETE", `/firewalls/${FW}/instances/100`, undefined],
    ]);
  });

  it("lists the upgrade offers without the current plan, and never guesses a price", async () => {
    const s = serve([{ body: { data: [{ productId: "V1", current: true, vsPrice: 1 }, { productId: "V5", name: "VPS M", cpuCores: 4, ramSizeGb: 8, diskSizeGb: 200, vsPrice: 4.99, priceDifferenceWithoutStorageExtension: "4.02" }] } }]);
    expect(await new ContaboApiClient().listUpgradeOffers(CRED, "100")).toEqual([
      { productId: "V5", name: "VPS M", category: null, cpuCores: 4, ramGb: 8, diskGb: 200, price: 4.99, priceDifference: null, priceDifferenceWithStorage: null, locationChangeRequired: false },
    ]);
    expect(sent(s)).toEqual([["GET", "/compute/instances/100/products/available", undefined]]);
  });
});
