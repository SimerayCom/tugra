import { hostname } from "node:os";
import { haConfig, parseHostPort } from "./ha-config";
import { LeaderFence, NotLeaderError } from "./leader-fence";

describe("haConfig", () => {
  it("is off unless HUB_HA is 1: a hub that runs alone starts as before", () => {
    expect(haConfig({})).toBeNull();
    expect(haConfig({ HUB_HA: "" })).toBeNull();
    expect(haConfig({ HUB_HA: "0", HUB_HA_PORT: "4000", HUB_HA_ADDRESS: "x:1" })).toBeNull();
  });
  it("uses the container's host name and the defaults, blank values included", () => {
    expect(haConfig({ HUB_HA: "1", HUB_HA_PORT: "", HUB_HA_ADDRESS: "", HUB_HA_LEASE_SEC: "" })).toEqual({
      timing: { ttlMs: 30_000, renewMs: 6_000, marginMs: 6_000 },
      port: 3009,
      address: `${hostname()}:3009`,
    });
  });
  it("takes the operator's values", () => {
    expect(haConfig({ HUB_HA: "1", HUB_HA_PORT: "4100", HUB_HA_ADDRESS: "10.0.0.5:4200", HUB_HA_LEASE_SEC: "20" })).toEqual({
      timing: { ttlMs: 20_000, renewMs: 4_000, marginMs: 4_000 },
      port: 4100,
      address: "10.0.0.5:4200",
    });
  });
});

describe("parseHostPort", () => {
  it("reads names, IPv4 and bracketed IPv6", () => {
    expect(parseHostPort("hub-2:3009")).toEqual({ host: "hub-2", port: 3009 });
    expect(parseHostPort("10.0.0.5:3009")).toEqual({ host: "10.0.0.5", port: 3009 });
    expect(parseHostPort("[fd00::5]:3009")).toEqual({ host: "fd00::5", port: 3009 });
  });
  it.each(["hub-2", "hub-2:0", "hub-2:70000", "fd00::5:3009", "http://hub-2:3009", "a b:1", ":3009", ""])("refuses %p", (v) => {
    expect(parseHostPort(v)).toBeNull();
  });
});

describe("LeaderFence", () => {
  it("lets everything through in a hub that runs alone", () => {
    expect(() => new LeaderFence().check()).not.toThrow();
  });
  it("refuses once the lease is over and reports it", () => {
    const f = new LeaderFence();
    let valid = true;
    const lost = jest.fn();
    f.arm(() => valid, lost);
    f.check();
    expect(lost).not.toHaveBeenCalled();
    valid = false;
    expect(() => f.check()).toThrow(NotLeaderError);
    expect(lost).toHaveBeenCalledTimes(1);
  });
  it("shut() refuses even while the lease is valid and does not report a loss", () => {
    const f = new LeaderFence();
    const lost = jest.fn();
    f.arm(() => true, lost);
    f.shut();
    expect(() => f.check()).toThrow(NotLeaderError);
    expect(lost).not.toHaveBeenCalled();
  });
});
