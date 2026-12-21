import { BadRequestException, NotFoundException } from "@nestjs/common";
import { GrantPolicyExceptionSchema } from "./dto";
import { PolicyExceptionsService } from "./policy-exceptions.service";
import { PolicyImpactService } from "./policy-impact.service";
import { loadPolicyStance } from "../applications/policy-stance";
import { composeContentHash } from "../deploy/compose-effective";
import { TEMPLATES } from "../templates/catalog";
import type { PrismaService } from "../prisma/prisma.service";
import type { AuditService } from "../audit/audit.service";
import type { CryptoService } from "../crypto/crypto.service";
import type { TemplateCatalogService } from "../catalog/template-catalog.service";

describe("policy exceptions: recorded, audited, time-boxed, never for a new app", () => {
  function make(app: Record<string, unknown> | null = { id: "a1", name: "shop", policyLegacy: true }) {
    const rows: Record<string, unknown>[] = [];
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app), findMany: jest.fn().mockResolvedValue([{ id: "a1", name: "shop" }]) },
      policyException: {
        create: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          const r = { id: "e1", revokedAt: null, ...data };
          rows.push(r);
          return Promise.resolve(r);
        }),
        findUnique: jest.fn().mockImplementation(({ where }: { where: { id: string } }) => Promise.resolve(rows.find((r) => r.id === where.id) ?? null)),
        update: jest.fn().mockImplementation(({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          Object.assign(rows.find((r) => r.id === where.id) as object, data);
          return Promise.resolve({});
        }),
        findMany: jest.fn().mockImplementation(() => Promise.resolve(rows)),
      },
    } as unknown as PrismaService;
    const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    return { svc: new PolicyExceptionsService(prisma, audit), audit, rows, prisma };
  }
  const input = { appId: "a1", rules: ["docker-socket", "docker-socket", "privileged"], reason: "vendor image needs it until the v3 migration", days: 14 };

  it("records the rules (deduplicated), the reason, the admin and a visible expiry, and writes an audit entry", async () => {
    const { svc, audit } = make();
    const v = await svc.grant("admin1", input);
    expect(v).toMatchObject({ appId: "a1", appName: "shop", rules: ["docker-socket", "privileged"], status: "active", grantedBy: "admin1" });
    expect(Date.parse(v.expiresAt) - Date.parse(v.grantedAt)).toBe(14 * 86_400_000);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ actor: "admin1", action: "policy.exception.granted", target: "a1", meta: expect.objectContaining({ days: 14, rules: ["docker-socket", "privileged"], expiresAt: v.expiresAt }) }));
  });

  it("a NEW app has no exception path; an unknown app is a 404", async () => {
    await expect(make({ id: "a2", name: "n", policyLegacy: false }).svc.grant("admin1", { ...input, appId: "a2" })).rejects.toThrow(/enforced from its first deploy/);
    await expect(make(null).svc.grant("admin1", input)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("the schema caps the length at 30 days and refuses a wildcard, a warning rule, an empty list and a missing reason", () => {
    const ok = GrantPolicyExceptionSchema.safeParse(input);
    expect(ok.success).toBe(true);
    for (const bad of [{ days: 31 }, { days: 0 }, { days: 14.5 }, { rules: [] }, { rules: ["*"] }, { rules: ["unknown-key"] }, { reason: "short" }, { reason: "" }, { extra: 1 }]) {
      expect(GrantPolicyExceptionSchema.safeParse({ ...input, ...bad }).success).toBe(false);
    }
  });

  it("a revoked exception is audited and ends at once; the list shows active, expired and revoked with their dates", async () => {
    const { svc, audit, rows } = make();
    const v = await svc.grant("admin1", input);
    await svc.revoke("admin2", v.id);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ actor: "admin2", action: "policy.exception.revoked" }));
    expect((await svc.list())[0].status).toBe("revoked");
    await expect(svc.revoke("admin2", v.id)).rejects.toBeInstanceOf(NotFoundException);
    rows.push({ id: "old", appId: "a1", rules: ["privileged"], reason: "r", grantedBy: "x", grantedAt: new Date(0), expiresAt: new Date(Date.now() - 1000), revokedAt: null });
    expect((await svc.list()).map((x) => x.status)).toEqual(["revoked", "expired"]);
  });
});

describe("loadPolicyStance: only an unexpired, unrevoked exception counts", () => {
  it("a new app is strict without any query; an existing app carries its exceptions and the recorded grace date", async () => {
    const grace = new Date("2027-02-01T00:00:00Z");
    const findMany = jest.fn().mockResolvedValue([{ id: "e1", rules: ["privileged"], expiresAt: new Date("2027-01-20T00:00:00Z") }, { id: "e2", rules: ["privileged", "docker-socket"], expiresAt: new Date("2027-01-25T00:00:00Z") }]);
    const prisma = { instanceSettings: { findUnique: jest.fn().mockResolvedValue({ policyGraceEndsAt: grace }) }, policyException: { findMany } } as unknown as PrismaService;
    const strict = await loadPolicyStance(prisma, { id: "n", policyLegacy: false });
    expect(strict).toMatchObject({ legacy: false, excusedRules: [], graceEndsAt: null });
    expect(findMany).not.toHaveBeenCalled();
    const s = await loadPolicyStance(prisma, { id: "a1", policyLegacy: true });
    expect(s).toMatchObject({ legacy: true, excusedRules: ["privileged", "docker-socket"], graceEndsAt: grace.toISOString(), exceptions: [{ id: "e1" }, { id: "e2" }] });
    expect(s.usedExceptionIds).toEqual(new Set()); // nothing used until a decision excuses something
    expect(findMany.mock.calls[0][0].where).toMatchObject({ appId: "a1", revokedAt: null, expiresAt: { gt: expect.any(Date) } });
  });
});

describe("PolicyImpactService: read-only, per app compliant / needs change / critical", () => {
  const crypto = { decrypt: (s: string) => s } as unknown as CryptoService;
  const catalog = { get: (slug: string) => TEMPLATES[slug] } as unknown as TemplateCatalogService;
  const base = { id: "a1", name: "shop", teamId: "t1", serverId: "s1", source: "COMPOSE", policyLegacy: true, environmentId: null, gitUrl: null, composePath: null, composeAdopt: null, envEnc: null, composeNetworks: null, networks: [], templateSlug: null, templateComposeHashes: [], allowPrivilegedDockerOptions: false, dockerOptions: null, hostMounts: null };
  function make(rows: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
    const writes = jest.fn();
    const prisma = {
      instanceSettings: { findUnique: jest.fn().mockResolvedValue({ policyGraceEndsAt: new Date("2027-02-01T00:00:00Z") }) },
      application: { findMany: jest.fn().mockResolvedValueOnce(rows).mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), update: writes, create: writes, updateMany: writes, delete: writes },
      policyException: { findMany: jest.fn().mockResolvedValue([]), create: writes, update: writes },
      hubNetwork: { findUnique: jest.fn().mockResolvedValue(null), create: writes },
      environment: { findUnique: jest.fn().mockResolvedValue(null) },
      ...extra,
    } as unknown as PrismaService;
    return { svc: new PolicyImpactService(prisma, crypto, catalog), writes, prisma };
  }

  it("classifies a clean compose, a warning-only compose and a host-reaching compose, with rule / field / fix", async () => {
    const { svc } = make([
      { ...base, id: "ok", composeFile: "services:\n  web:\n    image: nginx\n    restart: always\n" },
      { ...base, id: "warn", composeFile: "services:\n  web:\n    image: nginx\n    some_future_key: 1\n" },
      { ...base, id: "crit", composeFile: "services:\n  web:\n    image: nginx\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n    privileged: true\n" },
    ]);
    const r = await svc.analyze();
    expect(r.apps.map((a) => [a.appId, a.status])).toEqual([["ok", "compliant"], ["warn", "needs_change"], ["crit", "critical"]]);
    expect(r.summary).toEqual({ apps: 3, compliant: 1, needsChange: 1, critical: 1, unverifiable: 0, legacy: 3 });
    expect(r.graceEndsAt).toBe("2027-02-01T00:00:00.000Z");
    const crit = r.apps[2].violations;
    expect(crit.map((v) => v.rule)).toEqual(expect.arrayContaining(["docker-socket", "privileged"]));
    expect(crit.every((v) => v.severity === "critical" && v.fix.length > 10 && v.field.length > 0)).toBe(true);
  });

  it("a variable-hidden bind is judged on the resolved model, and the report never carries the value", async () => {
    const { svc } = make([{ ...base, id: "v", envEnc: JSON.stringify({ SRC: "/data/s3cr3t-DO-NOT-LEAK" }), composeFile: 'services:\n  web:\n    image: nginx\n    volumes:\n      - "${SRC}:/d"\n' }]);
    const r = await svc.analyze();
    expect(r.apps[0].status).toBe("critical");
    expect(r.apps[0].violations[0].rule).toBe("host-bind");
    expect(JSON.stringify(r)).not.toContain("s3cr3t-DO-NOT-LEAK");
  });

  it("a git compose and an adopted stack are reported as unverifiable offline (never guessed)", async () => {
    const { svc } = make([{ ...base, id: "g", composeFile: null, gitUrl: "https://x/y.git", composePath: "docker-compose.yml" }, { ...base, id: "ad", composeFile: null, composeAdopt: { v: 1 } }]);
    const r = await svc.analyze();
    expect(r.apps.map((a) => a.status)).toEqual(["unverifiable", "unverifiable"]);
    expect(r.apps[0].notes.join(" ")).toMatch(/git compose/);
    expect(r.apps[1].notes.join(" ")).toMatch(/adopted/);
  });

  it("a hub-verified template keeps only the directives its catalog template carries; a claimed slug does not", async () => {
    const tpl = Object.entries(TEMPLATES).find(([, t]) => /docker\.sock/.test(t.composeFile) && !/\$\{/.test(t.composeFile.split("docker.sock")[0].slice(-60)))!;
    const [slug, def] = tpl;
    const { svc } = make([
      { ...base, id: "tpl", templateSlug: slug, composeFile: def.composeFile, templateComposeHashes: [composeContentHash(def.composeFile)], envEnc: JSON.stringify({}) },
      { ...base, id: "claim", templateSlug: slug, composeFile: def.composeFile, templateComposeHashes: [] },
    ]);
    const r = await svc.analyze();
    const rulesOf = (id: string) => r.apps.find((a) => a.appId === id)!.violations.map((v) => v.rule);
    expect(rulesOf("claim")).toContain("docker-socket");
    expect(rulesOf("tpl")).not.toContain("docker-socket");
    expect(r.apps.find((a) => a.appId === "claim")!.notes.join(" ")).toMatch(/not the catalog output/);
  });

  it("docker-run apps: privileged options and host folders are critical; a clean one is compliant", async () => {
    const { svc } = make([
      { ...base, id: "d1", source: "IMAGE", composeFile: null, dockerOptions: "--privileged" },
      { ...base, id: "d2", source: "IMAGE", composeFile: null, hostMounts: [{ hostPath: "/mnt/x", containerPath: "/x", readOnly: true }] },
      { ...base, id: "d3", source: "IMAGE", composeFile: null },
    ]);
    const r = await svc.analyze();
    expect(r.apps.map((a) => a.status)).toEqual(["critical", "critical", "compliant"]);
  });

  it("traefik.* labels are a finding without the owner's proxy-label grant and none with it; the grant excuses nothing else", async () => {
    const route = "--label traefik.http.routers.x.rule=Host(`x.example.com`)";
    const { svc } = make([
      { ...base, id: "p1", source: "IMAGE", composeFile: null, dockerOptions: route, allowProxyLabels: false },
      { ...base, id: "p2", source: "IMAGE", composeFile: null, dockerOptions: route, allowProxyLabels: true },
      { ...base, id: "p3", source: "IMAGE", composeFile: null, dockerOptions: "--privileged", allowProxyLabels: true },
      { ...base, id: "p4", source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx\n    labels:\n      traefik.enable: \"true\"\n", allowProxyLabels: true },
    ]);
    const r = await svc.analyze();
    expect(r.apps.map((a) => [a.appId, a.status])).toEqual([["p1", "critical"], ["p2", "compliant"], ["p3", "critical"], ["p4", "compliant"]]);
  });

  it("a network that another team's app or grant already holds is a critical foreign-network violation, without naming the other team", async () => {
    const { svc } = make([{ ...base, id: "n", networks: ["shared"], composeFile: null, source: "IMAGE" }], {});
    const prisma = (svc as unknown as { prisma: { hubNetwork: { findUnique: jest.Mock } } }).prisma;
    prisma.hubNetwork.findUnique.mockResolvedValue({ id: "g", teamId: "other-team-id", projectId: null });
    const r = await svc.analyze();
    expect(r.apps[0].violations[0]).toMatchObject({ rule: "foreign-network", severity: "critical" });
    expect(JSON.stringify(r)).not.toContain("other-team-id");
  });

  it("it only READS: no write of any kind is issued, and no agent is involved", async () => {
    const { svc, writes } = make([{ ...base, id: "x", composeFile: "services:\n  web:\n    image: nginx\n    privileged: true\n" }]);
    await svc.analyze();
    expect(writes).not.toHaveBeenCalled();
    expect(Object.keys(svc as object).sort()).toEqual(["catalog", "crypto", "logger", "prisma"]); // no agent / gateway dependency exists to call
  });
});

describe("no text claims a guarantee a shared Docker host cannot give", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require("node:path") as typeof import("node:path");
  const CLAIM = /isolated like a (vm|virtual machine)|(vm|virtual machine)[- ](level|grade|like)|fully isolated|completely isolated|hard(ware)? isolation|guaranteed isolation|strictly isolated/i;
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const n of fs.readdirSync(dir)) {
      const p = path.join(dir, n);
      if (fs.statSync(p).isDirectory()) {
        if (n !== "node_modules" && n !== ".next") walk(p, out);
      } else if (/\.(ts|tsx|json|md)$/.test(n) && !/\.(spec|test)\.ts$/.test(n)) out.push(p);
    }
    return out;
  };
  it("the hub's strings, the web locale files and the docs carry none", () => {
    const root = path.join(__dirname, "..", "..", "..", "..");
    const files = [...walk(path.join(root, "apps/hub-api/src")), ...walk(path.join(root, "apps/web/src/i18n/locales")), ...(fs.existsSync(path.join(root, "docs")) ? walk(path.join(root, "docs")) : [])];
    const hits = files.filter((f) => CLAIM.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(root, f));
    expect(hits).toEqual([]);
  });
});
