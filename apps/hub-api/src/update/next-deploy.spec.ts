import type { TemplateCatalogService } from "../catalog/template-catalog.service";
import type { CryptoService } from "../crypto/crypto.service";
import type { PrismaService } from "../prisma/prisma.service";
import { composeContentHash } from "../deploy/compose-effective";
import { TEMPLATES } from "../templates/catalog";
import { fitReport, nextDeployReport, type NextDeployReport } from "./next-deploy";
import { readOnlyUrl } from "./next-deploy-main";

const crypto = { decrypt: (s: string) => s } as unknown as CryptoService;
const catalog = { get: (slug: string) => TEMPLATES[slug] } as unknown as TemplateCatalogService;
const base = {
  id: "a1", name: "shop", teamId: "t1", serverId: "s1", environmentId: "e1", source: "IMAGE", image: "nginx:1", status: "RUNNING", domain: null, clusterId: null, policyLegacy: false,
  dockerOptions: null, allowPrivilegedDockerOptions: false, allowProxyLabels: false, hostMounts: null, customLabels: null, networks: [], composeNetworks: null, composeFile: null, composeAdopt: null,
  composePath: null, gitUrl: null, gitSourceId: null, templateSlug: null, templateComposeHashes: [], composeKeptVolumes: [], env: null, envEnc: null, isPreview: false, parentAppId: null,
};
const compose = (body: string) => `services:\n  web:\n    image: nginx\n${body}`;

function world(rows: Record<string, unknown>[], over: Record<string, unknown> = {}) {
  const none = { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) };
  // the list of apps is the only read with an order and a page size
  const application = { ...none, findMany: jest.fn(async (q: { take?: number; cursor?: unknown }) => (q.take && !q.cursor ? rows : [])) };
  const prisma = {
    application, hubNetwork: none, policyException: none, sharedVariable: none, projectVariable: none, environmentVariable: none, gitSource: none, environment: none, instanceSettings: none, privateImage: none, ...over,
  } as unknown as PrismaService;
  return { prisma, crypto, catalog };
}
const report = async (rows: Record<string, unknown>[], over?: Record<string, unknown>) => nextDeployReport(world(rows, over));

describe("which stored apps this release refuses at their next deploy", () => {
  it("names the app, the setting and the reason, and leaves a fine app out", async () => {
    const r = await report([{ ...base, id: "ok", name: "fine" }, { ...base, id: "bad", name: "raw", dockerOptions: "--privileged" }]);
    expect(r.total).toBe(2);
    expect(r.stopping).toEqual([{ appId: "bad", name: "raw", serverId: "s1", setting: "options", reason: expect.stringMatching(/privileged/), fix: null, already: false }]);
    expect(r.unread).toEqual([]);
  });

  it("what the owner allowed for an app does not stop it", async () => {
    const r = await report([{ ...base, dockerOptions: "--privileged", allowPrivilegedDockerOptions: true, hostMounts: [{ host: "/data/x", container: "/x" }] }]);
    expect(r.stopping).toEqual([]);
  });

  it("a compose file is judged by the rules of a deploy, with the reason and the fix", async () => {
    const r = await report([{ ...base, source: "COMPOSE", image: null, composeFile: compose("    privileged: true\n") }]);
    expect(r.stopping).toEqual([expect.objectContaining({ setting: "compose", reason: expect.any(String), fix: expect.any(String) })]);
  });

  it("an app from before the rules keeps its running exception, and one without it stops", async () => {
    const app = { ...base, source: "COMPOSE", image: null, policyLegacy: true, composeFile: compose("    privileged: true\n") };
    const excused = { findMany: jest.fn().mockResolvedValue([{ id: "x", rules: ["privileged"], expiresAt: new Date(Date.now() + 1e6) }]) };
    expect((await report([app], { policyException: excused })).stopping).toEqual([]);
    expect((await report([app])).stopping).toHaveLength(1);
  });

  it("a catalog template keeps what its own template carries", async () => {
    const [slug, def] = Object.entries(TEMPLATES).find(([, t]) => /docker\.sock/.test(t.composeFile) && !/\$\{/.test(t.composeFile))!;
    const app = { ...base, source: "COMPOSE", image: null, templateSlug: slug, composeFile: def.composeFile, templateComposeHashes: [composeContentHash(def.composeFile)] };
    expect((await report([app])).stopping).toEqual([]);
    expect((await report([{ ...app, templateComposeHashes: [] }])).stopping).toHaveLength(1);
  });

  it("the values of the team, the project and the environment are read too, and never end up in the reason", async () => {
    const team = { findMany: jest.fn().mockResolvedValue([{ key: "SRC", valueEnc: "/data/s3cr3t-folder" }]) };
    const r = await report([{ ...base, source: "COMPOSE", image: null, composeFile: compose('    volumes:\n      - "${SRC}:/d"\n') }], { sharedVariable: team });
    expect(r.stopping).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain("s3cr3t-folder");
  });

  it("a refusal that depends on a value the hub does not hold is not claimed: the app is listed as not read", async () => {
    const depends = { ...base, id: "d", source: "COMPOSE", image: null, composeFile: compose('    volumes:\n      - "${LINKED:?needed}:/d"\n') };
    const anyway = { ...base, id: "p", source: "COMPOSE", image: null, composeFile: compose("    privileged: true\n    environment:\n      URL: ${LINKED}\n") };
    const r = await report([depends, anyway]);
    expect(r.unread).toEqual([{ appId: "d", name: "shop", serverId: "s1", why: "variables" }]);
    expect(r.stopping.map((a) => a.appId)).toEqual(["p"]);
  });

  it("files the hub does not hold and an app it could not read are listed, never taken for fine", async () => {
    const broken = { findUnique: jest.fn().mockRejectedValue(new Error("db gone")) };
    const r = await report(
      [
        { ...base, id: "git", source: "COMPOSE", image: null, gitUrl: "https://github.com/a/b.git", composePath: "compose.yml" },
        { ...base, id: "own", source: "COMPOSE", image: null, composeAdopt: { v: 1 } },
        { ...base, id: "err", source: "GIT", image: null, gitUrl: "https://github.com/a/b.git", gitSourceId: "g1" },
      ],
      { gitSource: broken },
    );
    expect(r.unread.map((a) => [a.appId, a.why])).toEqual([["git", "git_compose"], ["own", "adopted"], ["err", "error"]]);
    expect(r.stopping).toEqual([]);
  });

  it("an image, a network and a repository address that belong to someone else", async () => {
    const r = await report(
      [
        { ...base, id: "img", image: "tugra_other1:3" },
        { ...base, id: "net", networks: ["shared-net"] },
        { ...base, id: "src", source: "GIT", image: null, gitSourceId: "g1", gitUrl: "https://git.example.com:8443/a/b.git" },
      ],
      {
        hubNetwork: { findUnique: jest.fn().mockResolvedValue({ teamId: "t2", projectId: null }) },
        gitSource: { findUnique: jest.fn().mockResolvedValue({ provider: "gitea", apiUrl: "https://git.example.com" }) },
      },
    );
    expect(r.stopping.map((a) => [a.appId, a.setting])).toEqual([["img", "image"], ["net", "networks"], ["src", "source"]]);
  });
});

it("the check of a new release opens the live database read-only, whatever the address says", () => {
  const url = new URL(readOnlyUrl("postgresql://u:p%40ss@db:5432/hub?schema=public&options=-c%20default_transaction_read_only%3Doff"));
  expect(url.searchParams.getAll("options")).toEqual([expect.stringContaining("default_transaction_read_only=on")]);
  expect([url.username, url.password, url.host, url.pathname, url.searchParams.get("schema")]).toEqual(["u", "p%40ss", "db:5432", "/hub", "public"]);
});

describe("fitting the report into what a command can answer", () => {
  it("drops from the end of the lists, the unread first, and says how many", () => {
    const row = (i: number) => ({ appId: `a${i}`, name: "n", serverId: "s", setting: "options" as const, reason: "r", fix: null, already: false });
    const r: NextDeployReport = { version: "1", total: 90, stopping: Array.from({ length: 40 }, (_, i) => row(i)), unread: Array.from({ length: 40 }, (_, i) => ({ appId: `u${i}`, name: "n", serverId: "s", why: "adopted" as const })), more: 0 };
    const fit = fitReport(r, (x) => x.stopping.length + x.unread.length <= 30);
    expect(fit.stopping.length + fit.unread.length).toBeLessThanOrEqual(30);
    expect(fit.unread).toEqual([]);
    expect(fit.more).toBe(80 - fit.stopping.length);
    expect(r.unread).toHaveLength(40);
  });
});
