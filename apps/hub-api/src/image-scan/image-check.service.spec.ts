import { gzipSync } from "node:zlib";
import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { buildHoldScript, buildReleaseScript } from "./hold";
import { ImageCheckService } from "./image-check.service";
import type { Advisory } from "./osv";

const IMAGE = `sha256:${"cd".repeat(32)}`;
const NAME = `tugra-read-${"0a".repeat(8)}`;
const frame = (os: string, list: string, kind = "dpkg") =>
  ["TUGRA_PKGS v1", `image ${IMAGE}`, `kind ${kind}`, `os ${Buffer.from(os).toString("base64")}`, `list ${gzipSync(list).toString("base64")}`, "TUGRA_PKGS_END", ""].join("\n");
const libs = (...lines: string[]) => ["TUGRA_LIBS v1", `list ${gzipSync(lines.join("\n")).toString("base64")}`, "TUGRA_LIBS_END", ""].join("\n");
const DEBIAN = frame('ID=debian\nVERSION_ID="12"\n', "libssl3\t3.0.14-1\topenssl \n");
const openssl: Advisory = { id: "CVE-2025-1", severity: "critical", score: 9.8, estimated: false, ranges: [["0", "3.0.15-1"]] };
const lodash: Advisory = { id: "CVE-2021-23337", severity: "high", score: 7.2, estimated: false, ranges: [["0", "4.17.21"]] };
const LODASH = "npm\tlodash\t4.17.20\t/app\tA";

function world(o: { enabled?: boolean; os?: string; libs?: { exitCode: number; output: string }; hold?: () => Promise<{ exitCode: number; output: string }>; at?: Date | null; known?: boolean } = {}) {
  const sent: string[] = [];
  const ws = {
    supportsOp: () => false,
    agentSupports: () => false,
    sendCommand: jest.fn(async (_server: string, script: string) => {
      sent.push(script);
      if (script.includes("docker create")) return o.hold ? o.hold() : { exitCode: 0, output: "" };
      if (script.includes("TUGRA_LIBS")) return o.libs ?? { exitCode: 0, output: libs() };
      if (script.includes("TUGRA_PKGS")) return { exitCode: 0, output: o.os ?? DEBIAN };
      return { exitCode: 0, output: "" };
    }),
  };
  const feeds = {
    refresh: jest.fn(async (..._a: unknown[]) => false),
    alone: jest.fn(async (_feed: string, run: () => Promise<unknown>) => run()),
    coverage: jest.fn(async () => (o.at === null ? null : { at: o.at ?? new Date(), known: o.known ?? true })),
    harmfulNames: jest.fn(async () => new Set<string>()),
    lookup: jest.fn(async (eco: string) => new Map<string, Advisory[]>(eco === "npm" ? [["lodash", [lodash]]] : [["openssl", [openssl]]])),
  };
  const prisma = { vulnFeed: { findUnique: jest.fn(async () => ({ ecosystems: ["Debian:11"] })) }, imageScan: { findMany: jest.fn(async () => [{ libPackages: [{ kind: "npm", name: "left-pad", version: "1.0.0", root: "", tool: false }] }]) } };
  return { svc: new ImageCheckService(prisma as never, ws as never, feeds as never, { enabled: async () => o.enabled ?? true } as never), sent, feeds };
}

describe("an image that has not started yet", () => {
  it("is read from a container that is never started, and that is removed", async () => {
    const w = world({ libs: { exitCode: 0, output: libs(LODASH) } });
    const r = await w.svc.check("s1", IMAGE);
    expect(r).toEqual({ findings: [{ id: "CVE-2025-1", severity: "critical", pkg: "openssl", version: "3.0.14-1", fixed: "3.0.15-1" }, { id: "CVE-2021-23337", severity: "high", pkg: "lodash", version: "4.17.20", fixed: "4.17.21" }], gaps: [] });
    expect(w.sent.join("\n")).not.toMatch(/docker (run|start|exec|pull)/);
    const name = /--name (tugra-read-[0-9a-f]{16}) /.exec(w.sent[0]!)![1]!;
    expect(w.sent.at(-1)).toBe(buildReleaseScript(name));
  });

  it("fetching a list for it keeps what the images that run need", async () => {
    const w = world({ libs: { exitCode: 0, output: libs(LODASH) } });
    await w.svc.check("s1", IMAGE);
    expect(w.feeds.refresh.mock.calls[0]!.slice(0, 2)).toEqual(["Debian", ["Debian:11", "Debian:12"]]);
    expect(w.feeds.refresh.mock.calls[1]![3]).toEqual(new Set(["lodash", "left-pad"]));
  });

  it.each<[string, Parameters<typeof world>[0], string[]]>([
    ["scanning is off", { enabled: false }, ["off"]],
    ["the container cannot be made", { hold: async () => ({ exitCode: 1, output: "" }) }, ["unreadable"]],
    ["the command fails", { hold: async () => { throw new Error("command timed out"); } }, ["unreadable"]],
    ["the list cannot be fetched", { at: null }, ["no_list"]],
    ["the list is days old", { at: new Date(Date.now() - 4 * 24 * 3_600_000) }, ["no_list"]],
    ["the release is not in the list", { known: false }, ["uncovered"]],
    ["another distribution", { os: frame("ID=wolfi\n", "openssl\t3.0\topenssl\n", "apk") }, ["uncovered"]],
    ["another package manager", { os: frame("ID=fedora\nVERSION_ID=41\n", "", "none") }, ["uncovered"]],
    ["an image that names no packages", { os: frame("", "", "none") }, ["no_packages"]],
    ["the libraries cannot be read", { libs: { exitCode: 9, output: "" } }, ["unreadable"]],
    ["too many libraries", { libs: { exitCode: 10, output: "" } }, ["too_many"]],
  ])("is not called clean when %s", async (_what, o, gaps) => {
    expect((await world(o).svc.check("s1", IMAGE)).gaps).toEqual(gaps);
  });

  it("a server that is away says nothing about the image: the deployment fails, as it does without a gate", async () => {
    await expect(world({ hold: async () => { throw new AgentOfflineException(); } }).svc.check("s1", IMAGE)).rejects.toThrow(AgentOfflineException);
  });

  it("what an old list knows still counts", async () => {
    const r = await world({ at: new Date(Date.now() - 4 * 24 * 3_600_000) }).svc.check("s1", IMAGE);
    expect(r.findings.map((f) => f.id)).toEqual(["CVE-2025-1"]);
  });
});

it("only names and ids of the hub's own making reach a script", () => {
  expect(buildHoldScript(NAME, IMAGE)).toContain(`docker create --name ${NAME} --label tugra.read=1 --network none ${IMAGE} true`);
  for (const [n, i] of [["x; reboot", IMAGE], [NAME, "nginx:latest"], [NAME, `${IMAGE} -v /:/h`]] as const) expect(() => buildHoldScript(n, i)).toThrow();
  expect(() => buildReleaseScript("shop")).toThrow();
});
