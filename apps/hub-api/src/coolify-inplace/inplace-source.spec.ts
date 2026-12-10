import { isSourceGone, sourceProof, tugraServes } from "./inplace-source";
import type { SourceProxy } from "../migration-runs/steps/cutover/swap-runtime";
import type { SwapHostState } from "../migration-runs/steps/cutover/proxy-swap";

const snapshot = { containerId: "a".repeat(64), name: "coolify-proxy", image: "traefik:v3.1", restartPolicy: "no" as const, running: false, ports: ["80>80/tcp", "443>443/tcp"] };
const found: SourceProxy = { ok: true, snapshot };
const absent: SourceProxy = { ok: false, code: "absent" };
const st = (o: Partial<SwapHostState> = {}): SwapHostState => ({ sourceRunning: "absent", target: "running", targetPorts: ["80>80/tcp", "443>443/tcp"], updateFailed: false, ...o });

describe("sourceProof: Coolify's side is gone only when the box says so, twice", () => {
  it("nothing is named coolify-proxy and the recorded id does not exist: gone", () => {
    expect(sourceProof(absent, st())).toBe("gone");
  });
  it.each([
    ["a container named coolify-proxy exists", found, st()],
    ["a container named coolify-proxy exists, from another image", { ok: false, code: "image" } as SourceProxy, st()],
    ["a container named coolify-proxy exists, with other ports", { ok: false, code: "ports" } as SourceProxy, st()],
    ["a container named coolify-proxy exists on the box that runs Coolify itself", { ok: false, code: "control-plane" } as SourceProxy, st()],
    ["the recorded container still exists, stopped", absent, st({ sourceRunning: false })],
    ["the recorded container still exists, running", absent, st({ sourceRunning: true })],
  ])("%s: present", (_n, inspect, held) => {
    expect(sourceProof(inspect, held)).toBe("present");
  });
  it.each([
    ["the name could not be read", { ok: false, code: "unreadable" } as SourceProxy, st()],
    ["the state of the proxies could not be read", absent, null],
    ["neither could", { ok: false, code: "unreadable" } as SourceProxy, null],
  ])("%s: unread, never gone", (_n, inspect, held) => {
    expect(sourceProof(inspect, held)).toBe("unread");
  });
});

describe("tugraServes", () => {
  it("needs Tugra's proxy running and publishing :80 and :443", () => {
    expect(tugraServes(st())).toBe(true);
    expect(tugraServes(st({ target: "exited" }))).toBe(false);
    expect(tugraServes(st({ target: "absent" }))).toBe(false);
    expect(tugraServes(st({ targetPorts: [] }))).toBe(false);
    expect(tugraServes(st({ targetPorts: ["80>80/tcp"] }))).toBe(false);
    expect(tugraServes(null)).toBe(false);
  });
});

describe("isSourceGone", () => {
  it("reads only a recorded goneSince", () => {
    expect(isSourceGone({ source: { goneSince: "2026-12-10T00:00:00.000Z" } })).toBe(true);
    expect(isSourceGone({ source: { unreadSince: "2026-12-10T00:00:00.000Z" } })).toBe(false);
    expect(isSourceGone({ source: {} })).toBe(false);
    expect(isSourceGone({})).toBe(false);
    expect(isSourceGone(null)).toBe(false);
    expect(isSourceGone([])).toBe(false);
  });
});
