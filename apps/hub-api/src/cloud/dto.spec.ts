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
  it("no server can be ordered at Contabo", () => {
    expect(ProvisionServerSchema.safeParse({ ...base, provider: "contabo" }).success).toBe(false);
  });
});
