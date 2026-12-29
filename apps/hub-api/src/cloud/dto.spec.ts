import { CreateCloudCredentialSchema, ProvisionServerSchema } from "./dto";

const base = { teamId: "t1", name: "web", cloudCredentialId: "cc1", location: "nbg1", serverType: "cx22" };

describe("ProvisionServerSchema", () => {
  it.each(["hetzner", "digitalocean", "vultr"])("accepts provider %s", (provider) => {
    expect(ProvisionServerSchema.safeParse({ ...base, provider }).success).toBe(true);
  });
  it("rejects an unknown provider", () => {
    expect(ProvisionServerSchema.safeParse({ ...base, provider: "aws" }).success).toBe(false);
  });
});

describe("CreateCloudCredentialSchema", () => {
  const contabo = { clientId: "a", clientSecret: "b", apiUser: "c", apiPassword: "d" };
  const ok = (v: object) => CreateCloudCredentialSchema.safeParse({ teamId: "t1", name: "x", ...v }).success;
  it("takes a token, or Contabo's four values, each for its own provider only", () => {
    expect(ok({ provider: "hetzner", apiToken: "t" })).toBe(true);
    expect(ok({ provider: "contabo", contabo })).toBe(true);
    expect(ok({ provider: "hetzner" })).toBe(false);
    expect(ok({ provider: "hetzner", contabo })).toBe(false);
    expect(ok({ provider: "contabo", apiToken: "t" })).toBe(false);
    expect(ok({ provider: "contabo", contabo, apiToken: "t" })).toBe(false);
    expect(ok({ provider: "contabo", contabo: { ...contabo, apiPassword: "" } })).toBe(false);
  });
  it("a name is trimmed, so that the server ordered with it is found again under it", () => {
    expect(ProvisionServerSchema.parse({ ...base, provider: "hetzner", name: " web " }).name).toBe("web");
    expect(ProvisionServerSchema.safeParse({ ...base, provider: "hetzner", name: "   " }).success).toBe(false);
  });

  it("an order repeats a whole price", () => {
    const order = { monthlyCents: 550, currency: "EUR", periodMonths: 1 };
    const ok = (o: object) => ProvisionServerSchema.safeParse({ ...base, provider: "contabo", order: o }).success;
    expect(ok(order)).toBe(true);
    for (const bad of [{ ...order, monthlyCents: 0 }, { ...order, monthlyCents: 5.5 }, { ...order, currency: "" }, { monthlyCents: 550 }, { ...order, note: "x" }]) expect(ok(bad)).toBe(false);
  });
});
