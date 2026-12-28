import { generateKeyPairSync } from "node:crypto";
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { Role } from "@prisma/client";
import { GitSourcesService } from "./git-sources.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";

const ALL_PERMS = ["apps:deploy", "apps:config", "databases", "backups", "servers:manage", "servers:ops", "terminal", "bulk", "monitors", "projects", "integrations", "variables"];

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

const audit = { log: jest.fn() } as unknown as AuditService;
const crypto = {
  encrypt: (s: string) => `enc(${s})`,
  decrypt: (s: string) => s.replace(/^enc\(/, "").replace(/\)$/, ""),
} as unknown as CryptoService;

function make(prisma: Partial<PrismaService>, access: Partial<TeamAccessService>) {
  return new GitSourcesService(prisma as PrismaService, access as TeamAccessService, audit, crypto);
}

describe("GitSourcesService.setSharing / shared sources", () => {
  const src = { id: "g1", name: "tugra-mrcandev", teamId: "t1", provider: "github", appId: "1", appSlug: null, installationId: "2", htmlUrl: null, createdAt: new Date(), sharedAllTeams: false };

  it("the instance owner can share a source with every team (audited)", async () => {
    const update = jest.fn().mockResolvedValue({ ...src, sharedAllTeams: true });
    const prisma = {
      gitSource: { findUnique: jest.fn().mockResolvedValue(src), update },
      user: { findUnique: jest.fn().mockResolvedValue({ isInstanceOwner: true }) },
    } as unknown as PrismaService;
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const v = await make(prisma, { requirePermission }).setSharing("u1", "g1", true);
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "integrations");
    expect(update).toHaveBeenCalledWith({ where: { id: "g1" }, data: { sharedAllTeams: true } });
    expect(v.sharedAllTeams).toBe(true);
  });

  it("anyone else is refused before anything changes", async () => {
    const update = jest.fn();
    const prisma = {
      gitSource: { findUnique: jest.fn().mockResolvedValue(src), update },
      user: { findUnique: jest.fn().mockResolvedValue({ isInstanceOwner: false }) },
    } as unknown as PrismaService;
    await expect(make(prisma, { requirePermission: jest.fn() }).setSharing("u2", "g1", true)).rejects.toThrow(/instance owner/);
    expect(update).not.toHaveBeenCalled();
  });

  it("lists the caller's teams' sources plus shared ones", async () => {
    const findMany = jest.fn().mockResolvedValue([{ ...src, teamId: "other", sharedAllTeams: true }]);
    const prisma = { gitSource: { findMany } } as unknown as PrismaService;
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t2", new Set(["read"])]])) };
    const rows = await make(prisma, access as unknown as Partial<TeamAccessService>).list("u1");
    expect(findMany.mock.calls[0][0].where).toEqual({ OR: [{ teamId: { in: ["t2"] } }, { sharedAllTeams: true }] });
    expect(rows[0].sharedAllTeams).toBe(true);
    expect(rows[0].canWrite).toBe(false); // read-only outside its own team
  });
});

describe("GitSourcesService", () => {
  it("encrypts secrets on create and never returns them", async () => {
    const create = jest.fn().mockResolvedValue({
      id: "s1", name: "gh", teamId: "t1", provider: "github", appId: "123",
      appSlug: null, installationId: "9", htmlUrl: null, createdAt: new Date(),
    });
    const svc = make({ gitSource: { create } } as unknown as PrismaService, { requirePermission: jest.fn().mockResolvedValue(undefined) });
    const v = await svc.create("u1", { name: "gh", teamId: "t1", appId: "123", privateKey: PEM, installationId: "9", webhookSecret: "wh" });
    const data = create.mock.calls[0][0].data;
    expect(data.privateKeyEnc).toBe(`enc(${PEM})`);
    expect(data.webhookSecretEnc).toBe("enc(wh)");
    expect(v).not.toHaveProperty("privateKeyEnc");
    expect(v).not.toHaveProperty("webhookSecretEnc");
  });

  it("maps the unique (teamId, appId) violation on connect to a 409, not a raw 500", async () => {
    const create = jest.fn().mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }));
    const svc = make({ gitSource: { create } } as unknown as PrismaService, { requirePermission: jest.fn().mockResolvedValue(undefined) });
    await expect(svc.create("u1", { name: "gh", teamId: "t1", appId: "123", privateKey: PEM })).rejects.toThrow(ConflictException);
  });

  it("appJwt produces an RS256 token issued by the app id", () => {
    const svc = make({} as PrismaService, {});
    const jwt = svc.appJwt("12345", PEM);
    const [h, p] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toMatchObject({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toMatchObject({ iss: "12345" });
    expect(jwt.split(".")).toHaveLength(3);
  });

  it("fetches and caches the installation token", async () => {
    const findUnique = jest.fn().mockResolvedValue({ id: "s1", appId: "123", installationId: "9", privateKeyEnc: `enc(${PEM})` });
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: "ghs_abc", expires_at: new Date(Date.now() + 3600_000).toISOString() }),
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    const svc = make({ gitSource: { findUnique } } as unknown as PrismaService, {});
    expect(await svc.installationToken("s1")).toBe("ghs_abc");
    expect(await svc.installationToken("s1")).toBe("ghs_abc"); // cached
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain("/app/installations/9/access_tokens");
  });

  describe("commitChecks", () => {
    const sha = "a".repeat(40);
    const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ ok: status < 400, status, headers: new Headers(headers), json: async () => body });
    const world = (reply: (url: string) => unknown) => {
      const urls: string[] = [];
      let tokens = 0;
      (global as unknown as { fetch: unknown }).fetch = jest.fn(async (url: string) => {
        if (url.includes("/access_tokens")) return answer(200, { token: `ghs_${++tokens}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
        urls.push(url);
        return reply(url);
      });
      const row = { id: "s1", appId: "123", installationId: "9", privateKeyEnc: `enc(${PEM})`, installations: [] };
      return { svc: make({ gitSource: { findUnique: jest.fn().mockResolvedValue(row) } } as unknown as PrismaService, {}), urls, tokens: () => tokens };
    };

    it("reads every page of the suites and the statuses", async () => {
      const suite = { app: { name: "GitHub Actions", slug: "github-actions" }, status: "completed", conclusion: "success", latest_check_runs_count: 1 };
      const t = world((u) => (u.includes("/check-suites") ? answer(200, { check_suites: u.endsWith("page=1") ? Array(100).fill(suite) : [{ ...suite, app: { slug: "lint" }, conclusion: null, status: "queued" }] }) : answer(200, { state: "pending", statuses: [{ context: "ci/x", state: "success" }] })));
      const r = await t.svc.commitChecks("s1", "git@github.com:acme/web.git", sha);
      expect(r).toMatchObject({ statuses: [{ context: "ci/x", state: "success" }] });
      expect((r as { suites: unknown[] }).suites).toHaveLength(101);
      expect((r as { suites: unknown[] }).suites[0]).toEqual({ name: "GitHub Actions", status: "completed", conclusion: "success", runs: 1, actions: true });
      expect((r as { suites: unknown[] }).suites[100]).toEqual({ name: "lint", status: "queued", conclusion: null, runs: 1, actions: false });
      expect(t.urls[0]).toBe(`https://api.github.com/repos/acme/web/commits/${sha}/check-suites?per_page=100&page=1`);
    });

    it("leaves out the statuses this hub writes itself: a deploy must not wait for its own result", async () => {
      const t = world((u) => (u.includes("/check-suites") ? answer(200, { check_suites: [] }) : answer(200, { statuses: [{ context: "tugra/production/web", state: "pending" }, { context: "ci/tugra/x", state: "success" }] })));
      expect(await t.svc.commitChecks("s1", "https://github.com/acme/web", sha)).toEqual({ suites: [], statuses: [{ context: "ci/tugra/x", state: "success" }] });
    });

    it("tells how two commits relate; an unknown commit is null, any other failure throws", async () => {
      const t = world(() => answer(200, { status: "behind" }));
      expect(await t.svc.commitOrder("s1", "https://github.com/acme/web.git", sha, "feat/x")).toBe("behind");
      expect(t.urls).toEqual([`https://api.github.com/repos/acme/web/compare/${sha}...feat%2Fx?per_page=1`]);
      expect(await world(() => answer(404, {})).svc.commitOrder("s1", "https://github.com/acme/web", sha, "main")).toBeNull();
      for (const reply of [answer(403, {}), answer(502, {}), answer(200, {}), answer(200, null)]) await expect(world(() => reply).svc.commitOrder("s1", "https://github.com/acme/web", sha, "main")).rejects.toThrow(/comparing two commits failed/);
    });

    it("a missing permission is said, and the next question uses a new token", async () => {
      const t = world(() => answer(403, { message: "Resource not accessible by integration" }));
      expect(await t.svc.commitChecks("s1", "https://github.com/acme/web", sha)).toBe("no_permission");
      await t.svc.commitChecks("s1", "https://github.com/acme/web", sha);
      expect(t.tokens()).toBe(2);
    });

    it("a rate limit, an outage and an odd answer throw: never taken for no checks", async () => {
      for (const reply of [answer(403, {}, { "x-ratelimit-remaining": "0" }), answer(403, {}, { "retry-after": "60" }), answer(502, {}), answer(200, {}), answer(200, null)]) {
        await expect(world(() => reply).svc.commitChecks("s1", "https://github.com/acme/web", sha)).rejects.toThrow(/reading the checks failed/);
      }
      await expect(world(() => answer(200, {})).svc.commitChecks("s1", "https://gitlab.com/acme/web", sha)).rejects.toThrow(/github\.com/);
    });
  });

  it("lists installation repositories", async () => {
    const findUnique = jest.fn().mockResolvedValue({ id: "s2", appId: "123", installationId: "9", privateKeyEnc: `enc(${PEM})`, teamId: "t1" });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_x", expires_at: new Date(Date.now() + 3600_000).toISOString() }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ repositories: [{ full_name: "acme/web", clone_url: "https://github.com/acme/web.git", private: true }] }) });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    const svc = make(
      { gitSource: { findUnique } } as unknown as PrismaService,
      { accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: "OWNER" }]])) },
    );
    const repos = await svc.listRepos("u1", "s2");
    expect(repos).toEqual([{ fullName: "acme/web", cloneUrl: "https://github.com/acme/web.git", private: true, defaultBranch: null }]);
  });

  it("list() sets canWrite per the caller's role in each source's team", async () => {
    const row = (id: string, teamId: string) => ({ id, name: id, teamId, provider: "github", appId: "1", appSlug: null, installationId: null, htmlUrl: null, createdAt: new Date() });
    const prisma = {
      gitSource: { findMany: jest.fn().mockResolvedValue([row("s1", "tOwner"), row("s2", "tViewer")]) },
    } as unknown as PrismaService;
    const access = {
      permissionsByTeam: jest.fn().mockResolvedValue(new Map([["tOwner", new Set(ALL_PERMS)], ["tViewer", new Set()]])),
    } as unknown as TeamAccessService;
    const list = await make(prisma as unknown as PrismaService, access).list("u1");
    expect(list.find((s) => s.id === "s1")!.canWrite).toBe(true);
    expect(list.find((s) => s.id === "s2")!.canWrite).toBe(false);
  });

  it("list() exposes cloneHost: github.com for a GitHub App, the instance host for a token source", async () => {
    const base = { teamId: "t1", appId: null, appSlug: null, installationId: null, htmlUrl: null, createdAt: new Date() };
    const rows = [
      { ...base, id: "gh", name: "gh", provider: "github", appId: "1" },
      { ...base, id: "gt", name: "gt", provider: "gitea", apiUrl: "https://Git.Example.com:8443/", tokenEnc: "enc(x)" },
      { ...base, id: "cb", name: "cb", provider: "codeberg", apiUrl: "https://codeberg.org", tokenEnc: "enc(y)" },
    ];
    const prisma = { gitSource: { findMany: jest.fn().mockResolvedValue(rows) } } as unknown as PrismaService;
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(ALL_PERMS)]])) } as unknown as TeamAccessService;
    const list = await make(prisma, access).list("u1");
    const host = (id: string) => list.find((s) => s.id === id)!.cloneHost;
    expect(host("gh")).toBe("github.com");
    expect(host("gt")).toBe("git.example.com");
    expect(host("cb")).toBe("codeberg.org");
  });

  it("appJwt signs with a PKCS#1 'BEGIN RSA PRIVATE KEY' key (Dokploy's format)", () => {
    const pkcs1 = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs1" }).toString();
    expect(pkcs1).toContain("BEGIN RSA PRIVATE KEY");
    const svc = make({} as PrismaService, {});
    const jwt = svc.appJwt("777", pkcs1);
    expect(jwt.split(".")).toHaveLength(3);
    expect(JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString())).toMatchObject({ iss: "777" });
  });

  describe("upsertForImport", () => {
    const pkcs1 = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs1" }).toString();
    // minimal in-memory upsert keyed by (teamId, appId)
    function store() {
      const rows = new Map<string, Record<string, unknown>>();
      const upsert = jest.fn(async ({ where, create, update }: { where: { teamId_appId: { teamId: string; appId: string } }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const k = `${where.teamId_appId.teamId}:${where.teamId_appId.appId}`;
        const prev = rows.get(k);
        const row = prev ? { ...prev, ...update } : { id: `gs-${rows.size + 1}`, ...create };
        rows.set(k, row);
        return { id: row.id as string };
      });
      return { rows, upsert };
    }

    it("creates then updates (idempotent): one row, same id, refreshed encrypted creds + installation; name preserved", async () => {
      const { rows, upsert } = store();
      const requirePermission = jest.fn().mockResolvedValue(undefined);
      const svc = make({ gitSource: { upsert } } as unknown as PrismaService, { requirePermission });
      const id1 = await svc.upsertForImport("u1", "t1", { name: "My App", appId: "4242", privateKey: pkcs1, installationId: "1", clientSecret: "cs", webhookSecret: "wh" });
      const id2 = await svc.upsertForImport("u1", "t1", { name: "Renamed?", appId: "4242", privateKey: PEM, installationId: "2" });
      expect(id2).toBe(id1);
      expect(rows.size).toBe(1);
      const row = rows.get("t1:4242")!;
      expect(row.name).toBe("My App"); // not clobbered on update
      expect(row.installationId).toBe("2");
      expect(row.privateKeyEnc).toBe(`enc(${PEM})`);
      expect(row.clientSecretEnc).toBe("enc(cs)"); // omitted on the 2nd call → kept, not nulled
      expect(row.webhookSecretEnc).toBe("enc(wh)");
      expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "integrations");
      expect(upsert.mock.calls[0][0].where).toEqual({ teamId_appId: { teamId: "t1", appId: "4242" } });
    });

    it("keeps an imported PKCS#1 key usable: decrypt → appJwt signs", async () => {
      const { rows, upsert } = store();
      const svc = make({ gitSource: { upsert } } as unknown as PrismaService, { requirePermission: jest.fn().mockResolvedValue(undefined) });
      await svc.upsertForImport("u1", "t1", { name: "n", appId: "9", privateKey: pkcs1 });
      const enc = rows.get("t1:9")!.privateKeyEnc as string;
      expect(() => svc.appJwt("9", crypto.decrypt(enc))).not.toThrow();
    });

    it("authorizes on the target team (forbidden → no write) and rejects an unparsable key without echoing it", async () => {
      const { upsert } = store();
      const denied = make({ gitSource: { upsert } } as unknown as PrismaService, { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("no")) });
      await expect(denied.upsertForImport("u1", "t1", { name: "n", appId: "9", privateKey: pkcs1 })).rejects.toThrow(ForbiddenException);
      const ok = make({ gitSource: { upsert } } as unknown as PrismaService, { requirePermission: jest.fn().mockResolvedValue(undefined) });
      await expect(ok.upsertForImport("u1", "t1", { name: "n", appId: "9", privateKey: "SECRET-NOT-A-PEM" })).rejects.toThrow(/invalid GitHub App private key/);
      const err = (await ok.upsertForImport("u1", "t1", { name: "n", appId: "9", privateKey: "SECRET-NOT-A-PEM" }).catch((x) => x)) as Error;
      expect(String(err?.message)).not.toContain("SECRET-NOT-A-PEM"); // the rejection never echoes the submitted key
      expect(upsert).not.toHaveBeenCalled();
    });
  });
});

describe("GitSourcesService: several installations of one GitHub App", () => {
  const future = new Date(Date.now() + 3600_000).toISOString();
  const row = {
    id: "g1", name: "gh", teamId: "t1", provider: "github", appId: "1", appSlug: "a", installationId: "10", htmlUrl: null, createdAt: new Date(),
    privateKeyEnc: `enc(${PEM})`,
    installations: [
      { installationId: "10", accountLogin: "alice", accountType: "User", avatarUrl: null },
      { installationId: "20", accountLogin: "Acme-Inc", accountType: "Organization", avatarUrl: null },
    ],
  };

  it("mints the token of the installation that owns the repo (case-insensitive), the primary otherwise", async () => {
    const urls: string[] = [];
    (global as unknown as { fetch: typeof fetch }).fetch = jest.fn(async (u: string) => {
      urls.push(u);
      return { ok: true, json: async () => ({ token: `tok${urls.length}`, expires_at: future }) };
    }) as unknown as typeof fetch;
    const svc = make({ gitSource: { findUnique: jest.fn().mockResolvedValue(row) } } as unknown as PrismaService, {});
    await svc.cloneToken("g1", "https://github.com/acme-inc/web.git");
    await svc.cloneToken("g1", "https://github.com/someone-else/web.git");
    expect(urls[0]).toContain("/app/installations/20/access_tokens");
    expect(urls[1]).toContain("/app/installations/10/access_tokens");
  });

  it("lists the repos of every installation once, de-duplicated", async () => {
    const fetchMock = jest.fn(async (u: string) => {
      if (u.includes("/access_tokens")) return { ok: true, json: async () => ({ token: "t", expires_at: future }) };
      const repos = u.includes("/installation/repositories") ? [{ full_name: "alice/one", clone_url: "https://github.com/alice/one.git", private: true }, { full_name: "Acme-Inc/two", clone_url: "https://github.com/Acme-Inc/two.git", private: false }] : [];
      return { ok: true, json: async () => ({ repositories: repos }) };
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    const svc = make({ gitSource: { findUnique: jest.fn().mockResolvedValue(row) } } as unknown as PrismaService, { accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: "OWNER" }]])) });
    const repos = await svc.listRepos("u1", "g1");
    expect(repos.map((r) => r.fullName)).toEqual(["alice/one", "Acme-Inc/two"]);
  });

  it("list() exposes installations and the webhook URL, never a secret", async () => {
    const prisma = { gitSource: { findMany: jest.fn().mockResolvedValue([{ ...row, webhookSecretEnc: "enc(x)" }]) } } as unknown as PrismaService;
    const svc = new GitSourcesService(prisma, { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["integrations"])]])) } as unknown as TeamAccessService, audit, crypto, { get: (k: string) => (k === "HUB_PUBLIC_URL" ? "https://hub.example.com/" : undefined) } as never);
    const [v] = await svc.list("u1");
    expect(v.installations.map((i) => i.accountLogin)).toEqual(["alice", "Acme-Inc"]);
    expect(v.webhookUrl).toBe("https://hub.example.com/webhooks/github/g1");
    expect(v.hasWebhook).toBe(true);
    expect(JSON.stringify(v)).not.toContain("enc(");
  });

  describe("a stale installation", () => {
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    const mockFetch = (goneIds: string[]) => {
      (global as unknown as { fetch: typeof fetch }).fetch = jest.fn(async (u: string) => {
        const gone = goneIds.find((id) => u.includes(`/app/installations/${id}/access_tokens`));
        if (gone) return { ok: false, status: 404, json: async () => ({}) };
        if (u.includes("/access_tokens")) return ok({ token: u.includes("/20/") ? "tok20" : "tok10", expires_at: future });
        return ok({ total_count: 3, repositories: [{ full_name: "alice/one", clone_url: "x", private: true }] });
      }) as unknown as typeof fetch;
    };

    it("is skipped: the other installations still list their repositories", async () => {
      mockFetch(["10"]);
      const svc = make({ gitSource: { findUnique: jest.fn().mockResolvedValue(row) } } as unknown as PrismaService, { accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: "OWNER" }]])) });
      expect((await svc.listRepos("u1", "g1")).map((r) => r.fullName)).toEqual(["alice/one"]);
    });

    it("fails clearly when every installation is gone (the source is not treated as 'sees nothing')", async () => {
      mockFetch(["10", "20"]);
      const svc = make({ gitSource: { findUnique: jest.fn().mockResolvedValue(row) } } as unknown as PrismaService, {});
      await expect(svc.installationRepoSet("g1")).rejects.toThrow(/no longer available/);
    });

    it("repoCount sums GitHub's totals without listing, skips a gone installation and is team-checked", async () => {
      mockFetch(["10"]);
      const svc = make({ gitSource: { findUnique: jest.fn().mockResolvedValue(row) } } as unknown as PrismaService, { accessByTeam: jest.fn().mockResolvedValue(new Map()) });
      await expect(svc.repoCount("u9", "g1")).rejects.toThrow(ForbiddenException);
      const member = make({ gitSource: { findUnique: jest.fn().mockResolvedValue(row) } } as unknown as PrismaService, { accessByTeam: jest.fn().mockResolvedValue(new Map([["t1", { role: "OWNER" }]])) });
      mockFetch([]);
      expect(await member.repoCount("u1", "g1")).toEqual({ count: 6 });
      const calls = (global.fetch as unknown as jest.Mock).mock.calls.map((c) => c[0] as string);
      expect(calls.filter((u) => u.includes("/installation/repositories")).every((u) => u.includes("per_page=1"))).toBe(true);
    });

    it("removeInstallation drops the row, hands the primary to another installation and needs the integrations permission", async () => {
      const del = jest.fn().mockResolvedValue({});
      const update = jest.fn().mockResolvedValue({});
      const after = { ...row, installationId: "20", installations: [row.installations[1]] };
      const prisma = {
        gitSource: { findUnique: jest.fn().mockResolvedValue(row), update, findUniqueOrThrow: jest.fn().mockResolvedValue(after) },
        gitSourceInstallation: { delete: del },
      } as unknown as PrismaService;
      const requirePermission = jest.fn().mockResolvedValue(undefined);
      const v = await make(prisma, { requirePermission }).removeInstallation("u1", "g1", "10");
      expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "integrations");
      expect(del).toHaveBeenCalledWith({ where: { sourceId_installationId: { sourceId: "g1", installationId: "10" } } });
      expect(update).toHaveBeenCalledWith({ where: { id: "g1" }, data: { installationId: "20" } });
      expect(v.installations.map((i) => i.installationId)).toEqual(["20"]);
      await expect(make(prisma, { requirePermission }).removeInstallation("u1", "g1", "999")).rejects.toThrow(/installation not found/);
      const denied = make(prisma, { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException()) });
      await expect(denied.removeInstallation("u2", "g1", "10")).rejects.toThrow(ForbiddenException);
    });
  });
});

describe("GitSourcesService.enableGithubWebhook", () => {
  const src = { id: "g1", name: "tugra-mrcandev", teamId: "t1", provider: "github", appId: "123", appSlug: null, installationId: "2", htmlUrl: null, createdAt: new Date(), sharedAllTeams: false, privateKeyEnc: `enc(${PEM})`, webhookSecretEnc: null };
  const json = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body });

  it("points the App's webhook at this hub with a fresh secret and keeps the secret encrypted", async () => {
    const update = jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...src, ...data }));
    const prisma = { gitSource: { findUnique: jest.fn().mockResolvedValue(src), update } } as unknown as PrismaService;
    const fetchMock = jest.fn().mockResolvedValueOnce(json({ events: ["push", "pull_request"] })).mockResolvedValueOnce(json({}));
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    const requirePermission = jest.fn().mockResolvedValue(undefined);
    const v = await make(prisma, { requirePermission }).enableGithubWebhook("u1", "g1");
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "integrations");
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/app$/);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toMatch(/\/app\/hook\/config$/);
    expect(init.method).toBe("PATCH");
    const body = JSON.parse(init.body as string);
    expect(body.url).toMatch(/\/webhooks\/github\/g1$/);
    expect(body.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(update).toHaveBeenCalledWith({ where: { id: "g1" }, data: { webhookSecretEnc: `enc(${body.secret})` } });
    expect(v.hasWebhook).toBe(true);
    expect(JSON.stringify(v)).not.toContain(body.secret);
  });

  it("an App that does not subscribe to push is refused before anything changes", async () => {
    const update = jest.fn();
    const prisma = { gitSource: { findUnique: jest.fn().mockResolvedValue(src), update } } as unknown as PrismaService;
    const fetchMock = jest.fn().mockResolvedValueOnce(json({ events: ["pull_request"] }));
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    await expect(make(prisma, { requirePermission: jest.fn() }).enableGithubWebhook("u1", "g1")).rejects.toBeInstanceOf(ConflictException);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  const refused = async (info: unknown) => {
    const prisma = { gitSource: { findUnique: jest.fn().mockResolvedValue(src), update: jest.fn() } } as unknown as PrismaService;
    (global as unknown as { fetch: typeof fetch }).fetch = jest.fn().mockResolvedValueOnce(json(info)) as unknown as typeof fetch;
    try {
      await make(prisma, { requirePermission: jest.fn() }).enableGithubWebhook("u1", "g1");
    } catch (e) {
      return (e as ConflictException).getResponse() as Record<string, unknown>;
    }
    throw new Error("expected a refusal");
  };

  it("the refusal for a user-owned App carries the settings page, the permissions page and the exact webhook URL", async () => {
    const body = await refused({ events: [], slug: "tugra-mrcandev", owner: { login: "mrcandev", type: "User" } });
    expect(body.code).toBe("github_app_no_push_event");
    expect(body.settingsUrl).toBe("https://github.com/settings/apps/tugra-mrcandev");
    expect(body.permissionsUrl).toBe("https://github.com/settings/apps/tugra-mrcandev/permissions");
    expect(body.webhookUrl).toMatch(/\/webhooks\/github\/g1$/);
  });

  it("the refusal for an organization-owned App points at the organization's settings", async () => {
    const body = await refused({ events: ["pull_request"], slug: "tugra-acme", owner: { login: "acme-inc", type: "Organization" } });
    expect(body.settingsUrl).toBe("https://github.com/organizations/acme-inc/settings/apps/tugra-acme");
    expect(body.permissionsUrl).toBe("https://github.com/organizations/acme-inc/settings/apps/tugra-acme/permissions");
  });

  it("an unreadable slug leaves the links out instead of guessing", async () => {
    const body = await refused({ events: [], owner: { login: "x", type: "User" } });
    expect(body.settingsUrl).toBeNull();
    expect(body.permissionsUrl).toBeNull();
    expect(body.webhookUrl).toMatch(/\/webhooks\/github\/g1$/);
  });

  it("a GitHub refusal to set the hook keeps the old state", async () => {
    const update = jest.fn();
    const prisma = { gitSource: { findUnique: jest.fn().mockResolvedValue(src), update } } as unknown as PrismaService;
    const fetchMock = jest.fn().mockResolvedValueOnce(json({ events: ["push"] })).mockResolvedValueOnce(json({}, false, 403));
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    await expect(make(prisma, { requirePermission: jest.fn() }).enableGithubWebhook("u1", "g1")).rejects.toThrow(/HTTP 403/);
    expect(update).not.toHaveBeenCalled();
  });
});
