import { gzipSync } from "node:zlib";
import { appVersion } from "@tugra/shared";
import * as nextDeploy from "./next-deploy";
import { NEXT_DEPLOY_MARKER } from "./release-check-script";
import { UpdatePreflightService } from "./update-preflight.service";

const DIGEST = "d".repeat(64);
const ENTRY = { version: "99.0.0", imageDigests: { hub: DIGEST }, publishedAt: "2026-12-01T00:00:00Z", changelogUrl: "https://example.com/c" };
const app = (id: string) => ({ appId: id, name: id, serverId: "s", setting: "options" as const, reason: "r", fix: null, already: false });
const REPORT = { version: "99.0.0", total: 5, stopping: [app("old"), app("new")], unread: [], more: 0 };
const answer = (r: object) => `${NEXT_DEPLOY_MARKER}${gzipSync(JSON.stringify(r)).toString("base64")}\n`;
const FACTS = ["checkout=/opt/tugra", "snapshot=on", "dir=/repo/backups", "need=10", "have=99000000000", "path=/var/lib/docker", "disk=ok"].map((l) => `TUGRA_FACT ${l}\n`).join("");

function rig(o: { entry?: object | null; online?: boolean; capabilities?: string[]; facts?: string; check?: { exitCode: number; output: string } | Error; local?: null; scheduled?: boolean } = {}) {
  const kv = new Map<string, string>();
  const sendCommand = jest.fn(async (_id: string, script: string) => {
    if (script.includes("TUGRA_FACT")) return { exitCode: 0, output: o.facts ?? FACTS };
    if (o.check instanceof Error) throw o.check;
    return o.check ?? { exitCode: 0, output: answer(REPORT) };
  });
  const prisma = {
    server: {
      findFirst: jest.fn().mockResolvedValue(o.local === null ? null : { id: "hub", capabilities: o.capabilities ?? ["deploy"] }),
      findMany: jest.fn(async (q: { where?: { id?: { in?: string[] } } }) => (q.where?.id?.in ? [{ id: "n1", name: "node-1" }] : [{ id: "hub", name: "hub", lastSeenAt: null }, { id: "n2", name: "node-2", lastSeenAt: new Date(0) }])),
      count: jest.fn().mockResolvedValue(2),
    },
    application: { findMany: jest.fn().mockResolvedValue(["old", "new"].map((id) => ({ id, name: id, serverId: "n1" }))) },
    hubBackupConfig: { findUnique: jest.fn().mockResolvedValue({ enabled: o.scheduled ?? true, destinationId: null, extraDestinationId: "d1" }) },
    backupDestination: { findMany: jest.fn().mockResolvedValue([{ id: "d1", name: "offsite", type: "S3" }]) },
    hubBackup: { findFirst: jest.fn().mockResolvedValue({ createdAt: new Date(1000), completedAt: new Date(2000) }) },
    hubBackupDrill: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const svc = new UpdatePreflightService(
    prisma as never,
    { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => void kv.set(k, v) } as never,
    { verifyLatestEntry: jest.fn().mockResolvedValue(o.entry === null ? { status: "error", reason: "fetch" } : { status: "ok", channel: "beta", entry: o.entry ?? ENTRY }) } as never,
    { isOnline: (id: string) => id === "hub" && o.online !== false, sendCommand } as never,
    { list: jest.fn().mockResolvedValue([]) } as never,
    {} as never,
    {} as never,
  );
  return { svc, sendCommand };
}
beforeEach(() => jest.spyOn(nextDeploy, "nextDeployReport").mockResolvedValue({ ...REPORT, stopping: [app("old")] }));
afterEach(() => jest.restoreAllMocks());

describe("the update preflight", () => {
  it("before anyone asked it says so, and starts nothing by itself", async () => {
    const { svc, sendCommand } = rig();
    expect(await svc.view()).toMatchObject({ status: "ready", target: "99.0.0", check: { state: "none" }, apps: null, disk: { state: "unknown" } });
    expect(sendCommand).not.toHaveBeenCalled();
  });
  it("names the apps the new release stops, and which of them the running release refuses as well", async () => {
    const { svc } = rig();
    await svc.check(ENTRY as never);
    const v = await svc.view();
    expect(v.check).toMatchObject({ state: "checked", reason: null });
    expect(v.apps!.stopping.map((a) => [a.name, a.server, a.already])).toEqual([["new", "node-1", false], ["old", "node-1", true]]);
    expect(v.disk).toEqual({ state: "ok", needBytes: 10, haveBytes: 99_000_000_000, path: "/var/lib/docker" });
    expect(await svc.checkedFor(ENTRY as never)).toEqual({ checked: true, checkout: "/opt/tugra" });
  });
  it("the update's own copy and the scheduled backup are two different things", async () => {
    const { svc } = rig();
    await svc.check(ENTRY as never);
    const v = await svc.view();
    expect(v.snapshot).toMatchObject({ on: true, dir: "/opt/tugra/backups", last: null });
    expect(v.scheduled).toEqual({ enabled: true, destination: "offsite", offServer: true, lastBackupAt: new Date(2000).toISOString(), lastTestAt: null });
  });
  it("a scheduled backup that is switched off keeps nothing on another server, whatever its destination says", async () => {
    expect((await rig({ scheduled: false }).svc.view()).scheduled).toMatchObject({ enabled: false, offServer: false });
  });
  it("lists the servers whose agent is offline", async () => {
    expect((await rig().svc.view()).agents).toEqual({ total: 2, offline: [{ id: "n2", name: "node-2", lastSeenAt: new Date(0).toISOString() }] });
  });
  it.each([
    ["the hub's own server is not there", { local: null }, "no_local_agent"],
    ["its agent is offline", { online: false }, "agent_offline"],
    ["it may not deploy", { capabilities: [] }, "no_capability"],
    ["the release has no signed image digest", { entry: { version: "99.0.0" } }, "no_digest"],
    ["there is no room", { facts: "TUGRA_FACT need=10\nTUGRA_FACT have=5\nTUGRA_FACT disk=short\n" }, "disk"],
    ["the release has no check", { check: { exitCode: 25, output: "" } }, "no_check_in_release"],
    ["it answers nothing readable", { check: { exitCode: 0, output: "hello" } }, "run_failed"],
    ["the command fails", { check: new Error("socket") }, "run_failed"],
  ])("%s: not checked, with the reason, and never 'no app is affected'", async (_n, o, reason) => {
    const { svc } = rig(o as never);
    const entry = (o as { entry?: object }).entry ?? ENTRY;
    await svc.check(entry as never);
    const v = await svc.view();
    expect(v.check).toMatchObject({ state: "unchecked", reason });
    expect(v.apps).toBeNull();
    expect((await svc.checkedFor(entry as never)).checked).toBe(false);
  });
  it("no image is downloaded when there is no room for it", async () => {
    const { svc, sendCommand } = rig({ facts: "TUGRA_FACT need=10\nTUGRA_FACT have=5\nTUGRA_FACT disk=short\n" });
    await svc.check(ENTRY as never);
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });
  it("the answer for another release is not shown for this one", async () => {
    const { svc } = rig({ entry: { ...ENTRY, imageDigests: { hub: "e".repeat(64) } } });
    await svc.check(ENTRY as never);
    expect((await svc.view()).check.state).toBe("none");
  });
  it("the release list could not be read, and nothing newer: both said as they are", async () => {
    expect(await rig({ entry: null }).svc.view()).toMatchObject({ status: "error", target: null });
    expect(await rig({ entry: { version: appVersion() } }).svc.view()).toMatchObject({ status: "up-to-date", target: null, check: { state: "none" } });
  });
});
