import { ConflictException } from "@nestjs/common";
import { InFlightRegistry } from "./in-flight.registry";

const spec = { id: "db1", label: "shop", serverIds: ["s1"], teamId: "t1" };
const redis = (keys: Record<string, string>, queued = 0) => ({ get: jest.fn(async (k: string) => keys[k] ?? null), client: { llen: jest.fn(async () => queued) } });
const phase = (p: string) => ({ "instance:update:status": JSON.stringify({ phase: p, targetVersion: "0.2.0" }) });

describe("work that overwrites data, and an update", () => {
  it.each([
    ["the update holds its lease", { "instance:update:lock": "update:x" }],
    ["the agent of this very server is refreshed", { "instance:update:lock": "converge:a", "instance:update:scope": "converge:a s1" }],
    ["the scope is of an earlier lease", { "instance:update:lock": "converge:b", "instance:update:scope": "converge:a s9" }],
    ["the scope can not be read", { "instance:update:lock": "converge:a", "instance:update:scope": "converge:a" }],
    ["another agent is refreshed, but the hub is being replaced", { "instance:update:lock": "converge:a", "instance:update:scope": "converge:a s9", ...phase("recreating") }],
    ["the lease ran out under a slow update", phase("pulling")],
    ["the containers are being replaced", phase("recreating")],
    ["it is queued and the helper can still pick it up", phase("queued"), 1],
  ] as [string, Record<string, string>, number?][])("%s: refused, nothing is run and nothing stays registered", async (_n, keys, queued = 0) => {
    const reg = new InFlightRegistry(redis(keys, queued) as never);
    const fn = jest.fn();
    await expect(reg.overwriting(spec, fn)).rejects.toBeInstanceOf(ConflictException);
    expect(fn).not.toHaveBeenCalled();
    expect(reg.snapshot()).toEqual([]);
  });
  it.each([
    ["none has run", {}],
    ["only the agent of another server is refreshed", { "instance:update:lock": "converge:a", "instance:update:scope": "converge:a s9" }],
    ["only the updater is refreshed", { "instance:update:lock": "converge:a", "instance:update:scope": "converge:a " }],
    ["the last one is over", phase("done")],
    ["the last one never reached the queue", phase("queued")],
    ["the last one failed: a restore may be what is needed now", phase("failed")],
    ["the last one needs the owner", phase("recovery_required")],
  ] as [string, Record<string, string>][])("%s: it runs", async (_n, keys) => {
    expect(await new InFlightRegistry(redis(keys) as never).overwriting(spec, async () => "ok")).toBe("ok");
  });
  it("it is on the list before it asks, so an update that takes its lease meanwhile sees it", async () => {
    let seen: unknown;
    const reg: InFlightRegistry = new InFlightRegistry({ get: async () => ((seen ??= reg.snapshot()), null) } as never);
    await reg.overwriting(spec, async () => undefined);
    expect(seen).toEqual([expect.objectContaining({ kind: "restore", id: "db1", teamId: "t1" })]);
    expect(reg.snapshot()).toEqual([]);
  });
});
