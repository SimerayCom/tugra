import { planImport } from "./import-planner";
import { mapBuildPack } from "./buildpack-map";
import { ownerFleet } from "./__fixtures__/owner-fleet.scrubbed";
import type { ForeignFleet, ImportOptions } from "./foreign-fleet";

describe("mapBuildPack", () => {
  it("maps known build packs to Tugra source + build type", () => {
    expect(mapBuildPack({ buildPack: "nixpacks" })).toEqual({ source: "GIT", buildType: "NIXPACKS" });
    expect(mapBuildPack({ buildPack: "railpack" })).toEqual({ source: "GIT", buildType: "RAILPACK" });
    expect(mapBuildPack({ buildPack: "static" })).toEqual({ source: "GIT", buildType: "STATIC" });
    expect(mapBuildPack({ buildPack: "dockerfile" })).toEqual({ source: "GIT", buildType: "DOCKERFILE" });
    expect(mapBuildPack({ buildPack: "herokuish" })).toEqual({ source: "GIT", buildType: "HEROKU" });
    expect(mapBuildPack({ buildPack: "paketo" })).toEqual({ source: "GIT", buildType: "HEROKU" });
    expect(mapBuildPack({ buildPack: "dockercompose" })).toEqual({ source: "COMPOSE" });
    expect(mapBuildPack({ buildPack: "image" })).toEqual({ source: "IMAGE" });
  });
  it("falls back for an unknown build pack, with a note (git → Nixpacks, else image)", () => {
    expect(mapBuildPack({ buildPack: "unknown", git: { url: "x" } })).toMatchObject({ source: "GIT", buildType: "NIXPACKS", note: expect.any(String) });
    expect(mapBuildPack({ buildPack: "unknown" })).toMatchObject({ source: "IMAGE", note: expect.any(String) });
  });
});

const fleet: ForeignFleet = {
  servers: [{ ref: "srv1", name: "box-1" }],
  apps: [
    { sourceRef: "a1", name: "web", kind: "git", buildPack: "nixpacks", serverRef: "srv1", git: { url: "https://git/x", branch: "main" }, domains: [{ host: "a.com", primary: true }, { host: "www.a.com" }], env: [{ key: "K" }], volumes: [{ mountPath: "/data", hostPath: "/srv/x", type: "bind" }], links: [{ kind: "database", ref: "d1", envKey: "DATABASE_URL" }] },
    { sourceRef: "a2", name: "stack", kind: "compose", buildPack: "dockercompose", serverRef: "srv1", composeFile: "services: {}", domains: [{ host: "b.com" }] },
    { sourceRef: "a3", name: "mystery", kind: "image", buildPack: "unknown", serverRef: "srv1", installCommand: "npm ci" },
  ],
  databases: [
    { sourceRef: "d1", name: "orders", engine: "POSTGRES", version: "16", image: "pgvector/pgvector:pg16", credentials: { username: "u", database: "orders", secretRef: "d1" }, serverRef: "srv1" },
    { sourceRef: "d2", name: "edge", engine: "LIBSQL", serverRef: "srv1" },
  ],
  services: [],
  volumes: [{ name: "shared", mountPath: "/shared", type: "named" }],
  sharedEnv: [],
  warnings: [],
};
const opts: ImportOptions = { sourceKind: "coolify", targetServerId: "t-srv" };

describe("planImport", () => {
  const plan = planImport(fleet, opts);

  it("plans every app, database and volume (standalone + app-owned); counts blockers", () => {
    // volumes: standalone "shared" + a1's bind mount = 2; blockers: LIBSQL db + un-importable a3 = 2
    expect(plan.totals).toEqual({ apps: 3, databases: 2, volumes: 2, blockers: 2 });
    expect(plan.sourceKind).toBe("coolify");
    expect(plan.mode).toBe("copy");
  });

  it("namespaces itemRefs by kind:server:ref so same-named resources never collide", () => {
    const refs = plan.items.map((i) => i.itemRef).sort();
    expect(refs).toEqual(
      ["app:srv1:a1", "app:srv1:a2", "app:srv1:a3", "database:srv1:d1", "database:srv1:d2", "volume:_:shared", "volume:srv1:/srv/x"].sort(),
    );
  });

  it("orders an app after its linked database and its volume (dependsOn derived)", () => {
    const a1 = plan.items.find((i) => i.itemRef === "app:srv1:a1")!;
    expect(a1.dependsOn).toEqual(expect.arrayContaining(["database:srv1:d1", "volume:srv1:/srv/x"]));
    expect(a1.proposed.domain).toBe("a.com"); // primary wins
    expect(a1.risks.map((r) => r.code)).toEqual(expect.arrayContaining(["app.domain.multi", "app.volume.bind"]));
  });

  it("blocks LIBSQL (no dump path) and an app with no image and no git", () => {
    expect(plan.items.find((i) => i.itemRef === "database:srv1:d2")!.risks.some((r) => r.level === "blocker")).toBe(true);
    const a3 = plan.items.find((i) => i.itemRef === "app:srv1:a3")!;
    expect(a3.risks.some((r) => r.code === "app.image.missing" && r.level === "blocker")).toBe(true);
    expect(a3.risks.map((r) => r.code)).toEqual(expect.arrayContaining(["app.buildpack", "app.installCommand"]));
  });

  it("an app the source shows only after its own login is held back, like one whose password gate cannot be read", () => {
    const at = (extra: object) => planImport({ ...fleet, apps: [{ sourceRef: "s1", name: "site", kind: "image", image: "nginx:1", serverRef: "srv1", ...extra } as never] }, opts).items.find((i) => i.itemRef === "app:srv1:s1")!.risks;
    expect(at({ accessGate: ["in.example.com"] })).toContainEqual(expect.objectContaining({ level: "blocker", code: "app.accessGate", message: expect.stringContaining("in.example.com") }));
    expect(at({}).some((x) => x.code === "app.accessGate")).toBe(false);
  });

  it("an install command that goes to the app's build settings is no warning; one Tugra has no place for still is", () => {
    const at = (extra: object) => planImport({ ...fleet, apps: [{ sourceRef: "s1", name: "site", kind: "git", buildPack: "nixpacks", serverRef: "srv1", git: { url: "https://github.com/o/r.git" }, installCommand: "npm ci", ...extra }] }, opts).items.find((i) => i.itemRef === "app:srv1:s1")!.risks.map((x) => x.code);
    expect(at({ ownCommands: true })).not.toContain("app.installCommand");
    expect(at({})).toContain("app.installCommand");
  });

  it("a static site whose build the source finds by itself is said before the import", () => {
    const at = (extra: object) => planImport({ ...fleet, apps: [{ sourceRef: "s1", name: "site", kind: "git", buildPack: "static", serverRef: "srv1", git: { url: "https://github.com/o/r.git" }, ...extra }] }, opts).items.find((i) => i.itemRef === "app:srv1:s1")!.risks;
    expect(at({ staticBuildUnknown: true })).toContainEqual(expect.objectContaining({ level: "warn", code: "app.static.build" }));
    expect(at({}).map((x) => x.code)).not.toContain("app.static.build");
  });

  it("keeps a custom DB image and warns to match the Mongo name; never leaks secret values", () => {
    const d1 = plan.items.find((i) => i.itemRef === "database:srv1:d1")!;
    expect(d1.proposed).toMatchObject({ engine: "POSTGRES", image: "pgvector/pgvector:pg16" });
    // the plan carries an env COUNT, never values
    expect(plan.items.find((i) => i.itemRef === "app:srv1:a1")!.proposed.envCount).toBe(1);
    expect(JSON.stringify(plan)).not.toContain("secretRef"); // refs stay out of the plan too
  });

  it("produces a deterministic planHash (same input → same hash)", () => {
    expect(plan.planHash).toMatch(/^[a-f0-9]{32}$/);
    expect(planImport(fleet, opts).planHash).toBe(plan.planHash);
  });

  it("carries source-level warnings through to the plan, but never into the planHash", () => {
    expect(plan.warnings).toEqual([]);
    const withWarn = planImport({ ...fleet, warnings: ["3 compose-managed container(s) skipped"] }, opts);
    expect(withWarn.warnings).toEqual(["3 compose-managed container(s) skipped"]);
    expect(withWarn.planHash).toBe(plan.planHash); // advisory warnings must not perturb the hash
  });
});

describe("planImport — volume declare honesty (Portability-V1)", () => {
  const withVols: ForeignFleet = {
    servers: [{ ref: "s", name: "box" }],
    apps: [
      { sourceRef: "named", name: "named", kind: "git", buildPack: "nixpacks", serverRef: "s", git: { url: "g" }, volumes: [{ mountPath: "/data", type: "named" }, { mountPath: "/etc/x.conf", type: "file" }] },
      { sourceRef: "bindapp", name: "bindapp", kind: "git", buildPack: "nixpacks", serverRef: "s", git: { url: "g" }, volumes: [{ mountPath: "/media", hostPath: "/srv/m", type: "bind" }] },
      { sourceRef: "composed", name: "composed", kind: "compose", buildPack: "dockercompose", serverRef: "s", composeFile: "services: {}", volumes: [{ mountPath: "/data", type: "named" }] },
    ],
    databases: [], services: [], volumes: [], sharedEnv: [], warnings: [],
  };
  const plan = planImport(withVols, { sourceKind: "coolify" });
  const app = (ref: string) => plan.items.find((i) => i.itemRef === ref)!;

  it("describes an empty-but-declared named volume and no longer claims conversion; reports skipped mounts", () => {
    const a = app("app:s:named");
    const named = a.risks.find((r) => r.code === "app.volume.named")!;
    expect(named.message).toMatch(/EMPTY named volume/);
    expect(named.message).toMatch(/upload its DATA to the hub/i); // P3 v1: manual tar+curl upload, NOT an automated migrator step
    expect(named.message).not.toMatch(/converted/i);
    expect(named.message).not.toMatch(/the migrator('s)? volume step/i); // never claim an automated step that isn't shipped
    expect(a.proposed.volumeMounts).toBe(1); // the file mount is skipped; the named mount is declared
    // R34: the single-file mount is named in its own row (a migration run holds Start on it), not folded into the generic skip
    expect(a.risks.find((r) => r.code === "app.volume.file")).toMatchObject({ level: "warn", message: expect.stringContaining("/etc/x.conf") });
    expect(a.risks.map((r) => r.code)).not.toContain("app.volume.skipped");
    expect(app("app:s:bindapp").risks.map((r) => r.code)).not.toContain("app.volume.file");
  });

  it("describes a bind as an empty named volume at the container path (host folder not mounted)", () => {
    const b = app("app:s:bindapp");
    const bind = b.risks.find((r) => r.code === "app.volume.bind")!;
    expect(bind.message).toMatch(/EMPTY named volume/);
    expect(bind.message).not.toMatch(/converted/i);
    expect(b.proposed.volumeMounts).toBe(1);
  });

  it("blocks a Dokploy app or database whose name the data steps cannot take, and nothing else", () => {
    const f = { ...fleet, apps: [{ sourceRef: "my.site-ab12cd", name: "x", kind: "image" as const, buildPack: "image" as const, image: "a:1" }, { sourceRef: "my_site-ab12cd", name: "y", kind: "image" as const, buildPack: "image" as const, image: "a:1" }], databases: [{ sourceRef: "_db", name: "z", engine: "POSTGRES" as const }] } as ForeignFleet;
    const blocked = (sourceKind: ImportOptions["sourceKind"]) => planImport(f, { ...opts, sourceKind }).items.filter((i) => i.risks.some((r) => r.code === "source.name.unsupported")).map((i) => i.name).sort();
    expect(blocked("dokploy")).toEqual(["x", "z"]);
    expect(blocked("coolify")).toEqual([]);
    expect(planImport(f, { ...opts, sourceKind: "dokploy" }).totals.blockers).toBeGreaterThanOrEqual(2);
  });

  it("warns when the host of a repository is only assumed", () => {
    const codes = (hostAssumed?: true) => planImport({ ...fleet, apps: [{ sourceRef: "g", name: "g", kind: "git", buildPack: "nixpacks", git: { url: "https://gitlab.com/o/r.git", provider: "gitlab", ...(hostAssumed ? { hostAssumed } : {}) } }] }, opts).items.find((i) => i.name === "g")!.risks.map((r) => r.code);
    expect(codes(true)).toContain("app.git.host-assumed");
    expect(codes()).not.toContain("app.git.host-assumed");
    const compose = planImport({ ...fleet, apps: [{ sourceRef: "c", name: "c", kind: "compose", buildPack: "dockercompose", git: { url: "https://gitlab.com/o/r.git", provider: "gitlab", composePath: "docker-compose.yml", hostAssumed: true } }] }, opts).items.find((i) => i.name === "c")!.risks.map((r) => r.code);
    expect(compose).toContain("app.git.host-assumed");
    expect(compose).not.toContain("app.compose.missing");
    const at = (url: string) => planImport({ ...fleet, apps: [{ sourceRef: "g", name: "g", kind: "git", buildPack: "nixpacks", git: { url, provider: "gitea" } }] }, opts).items.find((i) => i.name === "g")!.risks.map((r) => r.code);
    expect(at("http://10.0.0.5:3000/o/r.git")).toContain("app.git.plain-http");
    expect(at("https://git.example.com/o/r.git")).not.toContain("app.git.plain-http");
  });

  it("warns that compose data stays behind, also when the source lists no volume for the app", () => {
    const risk = (composeData?: string[] | "unknown") =>
      planImport({ ...fleet, apps: [{ sourceRef: "stk", name: "stk", kind: "compose", buildPack: "dockercompose", composeFile: "services: {}", composeData }] }, opts).items.find((i) => i.name === "stk")!.risks.find((r) => r.code === "app.volume.compose-data");
    expect(risk(["db /var/lib/mysql"])).toMatchObject({ level: "warn", message: expect.stringContaining("db /var/lib/mysql") });
    expect(risk("unknown")).toMatchObject({ level: "warn", message: expect.stringContaining("not copied") });
    expect(risk([])).toBeUndefined();
    expect(risk()).toBeUndefined();
  });

  it("does not declare volumes for a compose app; flags that they live in the compose file", () => {
    const c = app("app:s:composed");
    expect(c.proposed.volumeMounts).toBe(0);
    expect(c.risks.some((r) => r.code === "app.volume.compose")).toBe(true);
    expect(c.risks.some((r) => r.code === "app.volume.bind" || r.code === "app.volume.named")).toBe(false);
  });

  it("local-docker (carried) keeps the re-attach wording and declares no mapper-derived mounts", () => {
    const carried = planImport({ ...withVols, apps: [withVols.apps[0]] }, { sourceKind: "local-docker" });
    const a = carried.items.find((i) => i.itemRef === "app:s:named")!;
    const named = a.risks.find((r) => r.code === "app.volume.named")!;
    expect(named.message).toMatch(/re-attached/);
    expect(a.proposed.volumeMounts).toBeUndefined(); // the mapper is not run for local-docker (it adopts in place)
  });

  it("does not claim a volume is declared when every mount of the app is skipped", () => {
    const f: ForeignFleet = {
      servers: [{ ref: "s", name: "b" }],
      apps: [{ sourceRef: "x", name: "x", kind: "git", buildPack: "nixpacks", serverRef: "s", git: { url: "g" }, volumes: [{ mountPath: "/my data", type: "named" }] }],
      databases: [], services: [], volumes: [], sharedEnv: [], warnings: [],
    };
    const a = planImport(f, { sourceKind: "coolify" }).items.find((i) => i.itemRef === "app:s:x")!;
    expect(a.risks.some((r) => r.code === "app.volume.named")).toBe(false); // the only mount was skipped (invalid-path)
    expect(a.risks.find((r) => r.code === "app.volume.skipped")!.message).toMatch(/invalid-path/);
    expect(a.proposed.volumeMounts).toBe(0);
  });

  it("keeps planHash independent of the source's mount discovery order", () => {
    const mk = (vols: unknown[]): ForeignFleet => ({
      servers: [{ ref: "s", name: "b" }],
      apps: [{ sourceRef: "x", name: "x", kind: "git", buildPack: "nixpacks", serverRef: "s", git: { url: "g" }, volumes: vols as never }],
      databases: [], services: [], volumes: [], sharedEnv: [], warnings: [],
    });
    const vols = [{ mountPath: "/a", type: "file" }, { mountPath: "/b/../c", type: "named" }];
    const forward = planImport(mk(vols), { sourceKind: "coolify" }).planHash;
    const reversed = planImport(mk([...vols].reverse()), { sourceKind: "coolify" }).planHash;
    expect(forward).toBe(reversed);
  });
});

describe("planImport — private GitHub-App repos (İş 2)", () => {
  const gh: ForeignFleet = {
    servers: [{ ref: "s", name: "box" }],
    apps: [
      { sourceRef: "priv", name: "priv", kind: "git", buildPack: "nixpacks", serverRef: "s", git: { url: "https://github.com/o/r.git", provider: "github" } },
      { sourceRef: "pub", name: "pub", kind: "git", buildPack: "nixpacks", serverRef: "s", git: { url: "https://github.com/o/pub.git" } },
    ],
    databases: [], services: [], volumes: [], sharedEnv: [], warnings: [],
  };
  const plan = planImport(gh, { sourceKind: "coolify" });

  it("warns (not blocks) that a private GitHub repo will be auto-linked to a connected GitHub App", () => {
    const priv = plan.items.find((i) => i.itemRef === "app:s:priv")!;
    const r = priv.risks.find((x) => x.code === "app.git.private");
    expect(r).toBeDefined();
    expect(r!.level).toBe("warn"); // never a blocker — the import proceeds and auto-links when possible
  });

  it("does NOT warn for a plain (public) git URL", () => {
    const pub = plan.items.find((i) => i.itemRef === "app:s:pub")!;
    expect(pub.risks.some((x) => x.code === "app.git.private")).toBe(false);
  });
});

describe("planImport — compose source blocker (git-sourced compose)", () => {
  const compose = (over: Record<string, unknown>) =>
    planImport({ ...fleet, databases: [], apps: [{ sourceRef: "c", name: "c", kind: "compose", buildPack: "dockercompose", serverRef: "srv1", ...over }] }, opts).items.find((i) => i.kind === "app")!;
  const codes = (item: { risks: Array<{ code: string }> }) => item.risks.map((r) => r.code);

  it("does NOT raise app.compose.missing for a git-compose (no composeFile, git source with composePath)", () => {
    const it1 = compose({ git: { url: "https://github.com/acme/playtolk.git", branch: "main", composePath: "docker-compose.prod.yml" } });
    expect(codes(it1)).not.toContain("app.compose.missing");
    expect(it1.risks.some((r) => r.level === "blocker")).toBe(false);
  });

  it("STILL raises app.compose.missing when there is neither a composeFile nor a git source", () => {
    expect(codes(compose({}))).toContain("app.compose.missing");
  });

  it("a raw compose (composeFile set) plans without the blocker", () => {
    const it2 = compose({ composeFile: "services: {}" });
    expect(codes(it2)).not.toContain("app.compose.missing");
    expect(codes(it2)).toContain("app.compose");
    expect(it2.risks.find((r) => r.code === "app.compose")?.message).toMatch(/stored as-is and validated \(assertSafeCompose\).*not rewritten/i); // honest: no magic-var rewrite for app composes
  });

  it("a git-compose is honest: deploy-time validation note, and warns per-service domains aren't carried; no path warn when composePath is known", () => {
    const it3 = compose({
      git: { url: "https://github.com/acme/playtolk.git", branch: "main", composePath: "docker-compose.prod.yml", provider: "github" },
      domains: [{ host: "playtolk.com", primary: true, serviceRef: "playtolk-web" }],
    });
    expect(it3.risks.find((r) => r.code === "app.compose")?.message).toMatch(/cloned from git and validated at deploy/i);
    expect(codes(it3)).toContain("app.compose.domains"); // per-service domains deferred → warned, not silently lost
    expect(it3.risks.find((r) => r.code === "app.compose.domains")?.message).toContain("playtolk-web");
    expect(codes(it3)).not.toContain("app.compose.path"); // composePath is known
  });

  it("a git-compose with an UNKNOWN composePath (e.g. a tokenless Coolify git-compose) warns instead of silently defaulting", () => {
    const it4 = compose({ git: { url: "https://github.com/acme/x.git", branch: "main" } });
    expect(codes(it4)).not.toContain("app.compose.missing"); // allowed…
    expect(codes(it4)).toContain("app.compose.path"); // …but the compose path is flagged, not silently docker-compose.yml
  });
});

describe("planImport — project/environment tree (L5)", () => {
  const treeFleet = (): ForeignFleet => ({
    servers: [{ ref: "s" }],
    apps: [
      { sourceRef: "a", name: "web", kind: "image", buildPack: "image", image: "nginx", serverRef: "s", projectRef: "p1", environmentRef: "e1" },
      { sourceRef: "loose", name: "loose", kind: "image", buildPack: "image", image: "nginx", serverRef: "s" },
    ],
    databases: [{ sourceRef: "d", name: "db", engine: "MYSQL", version: "8", credentials: { username: "u" }, serverRef: "s", projectRef: "p2", environmentRef: "e2" }],
    services: [], volumes: [], sharedEnv: [],
    projects: [
      { ref: "p1", name: "DiesDigital", tags: [], environments: [{ ref: "e1", name: "production", isDefault: true }] },
      { ref: "p2", name: "PlayTolk", tags: [], environments: [{ ref: "e2", name: "staging", isDefault: false }] },
    ],
    warnings: [],
  });
  const o: ImportOptions = { sourceKind: "dokploy" };

  it("names the target project/environment as an INFO risk (never a blocker) on each tagged app/db", () => {
    const plan = planImport(treeFleet(), o);
    const app = plan.items.find((i) => i.itemRef === "app:s:a")!;
    const db = plan.items.find((i) => i.itemRef === "database:s:d")!;
    expect(app.risks.find((r) => r.code === "app.project")).toMatchObject({ level: "info", message: expect.stringContaining('project "DiesDigital", environment "production"') });
    expect(db.risks.find((r) => r.code === "db.project")).toMatchObject({ level: "info", message: expect.stringContaining('project "PlayTolk", environment "staging"') });
    expect(plan.items.find((i) => i.itemRef === "app:s:loose")!.risks.map((r) => r.code)).not.toContain("app.project"); // no ref → no risk
    expect(plan.totals.blockers).toBe(0);
  });

  it("planHash is stable across two scans and independent of discovery order", () => {
    const a = planImport(treeFleet(), o).planHash;
    const f2 = treeFleet();
    f2.apps.reverse();
    expect(planImport(f2, o).planHash).toBe(a);
  });

  it("a source with NO tree (coolify) gets no project risk and an identical plan to before", () => {
    const f = treeFleet();
    delete f.projects;
    for (const r of [...f.apps, ...f.databases]) { delete r.projectRef; delete r.environmentRef; }
    const codes = planImport(f, o).items.flatMap((i) => i.risks.map((r) => r.code));
    expect(codes).not.toContain("app.project");
    expect(codes).not.toContain("db.project");
  });
});

describe("planHash golden (G3-C: sourceExtras / notCarried are advisory and never hashed)", () => {
  const gf = (extra: Partial<ForeignFleet["apps"][number]> = {}): ForeignFleet => ({
    servers: [{ ref: "srv1" }],
    apps: [
      { sourceRef: "a1", name: "web", kind: "git", buildPack: "dockerfile", serverRef: "srv1", git: { url: "https://git/x", branch: "main", dockerfilePath: "Dockerfile" }, domains: [{ host: "a.com", primary: true }], ports: [3000], env: [{ key: "K" }], ...extra },
    ],
    databases: [],
    services: [],
    volumes: [],
    sharedEnv: [],
    warnings: [],
  });

  it("equals the hash recorded BEFORE this change, and the same fleet with sourceExtras + notCarried hashes identically", () => {
    const o: ImportOptions = { sourceKind: "coolify" };
    const GOLDEN = "5dcb2dccbf2ed9c404f8cd762f847bbf"; // recorded on HEAD 7038aca6, BEFORE G3-C
    const bare = planImport(gf(), o);
    expect(bare.planHash).toBe(GOLDEN);
    const rich = planImport(gf({ sourceExtras: { labels: true, dockerfile: true }, notCarried: [{ field: "basicAuth", level: "warn", reason: "x" }] }), o);
    expect(rich.planHash).toBe(GOLDEN);
    expect(JSON.stringify(rich.items)).not.toMatch(/sourceExtras|notCarried|basicAuth/);
  });
});

describe("planHash is a pure source-drift guard (editable import mapping)", () => {
  it("pins the scrubbed owner-fleet hash to a literal (any change to plan content or options breaks this on purpose)", () => {
    const plan = planImport(ownerFleet(), { sourceKind: "coolify" });
    expect(plan.planHash).toBe("078cbc2394538d02fbd8d9311cc35e13"); // re-pinned after services became plan items (group-4 lane C)
  });
  it("options carry no mapping key and the hash does not depend on any stored profile", () => {
    const f = ownerFleet();
    const a = planImport(f, { sourceKind: "coolify" });
    const b = planImport(f, { sourceKind: "coolify" });
    expect(a.planHash).toBe(b.planHash);
    expect(Object.keys(a)).not.toContain("mapping");
    expect(JSON.stringify(a)).not.toMatch(/mapping/i);
  });
});

describe("planImport dbDataModes (physical volume copy)", () => {
  const POSTGRES_REF = "database:srv1:d1";

  it("the planHash of an existing plan is byte-identical: a hash captured before the option existed", () => {
    // Captured from the pre-change planner on this exact fixture/options (the `dbDataModes` key does not exist then).
    expect(planImport(fleet, opts).planHash).toBe("c8cdc05e3d15e65544bb4775f22223a1"); // re-pinned after the multi-domain note followed the apply (flow lane importer)
    expect(planImport(fleet, { ...opts, dbDataModes: undefined }).planHash).toBe(planImport(fleet, opts).planHash);
    const dbItem = planImport(fleet, opts).items.find((i) => i.itemRef === POSTGRES_REF)!;
    expect(Object.keys(dbItem.proposed)).toEqual(["engine", "version", "image", "database"]); // no dataMode key
  });

  it("opting a Postgres database in sets proposed.dataMode, adds the locked-values note and changes the planHash", () => {
    const base = planImport(fleet, opts);
    const vol = planImport(fleet, { ...opts, dbDataModes: { [POSTGRES_REF]: "volume" } });
    expect(vol.planHash).not.toBe(base.planHash);
    const it = vol.items.find((i) => i.itemRef === POSTGRES_REF)!;
    expect(it.proposed).toMatchObject({ dataMode: "volume", version: "16", image: "pgvector/pgvector:pg16" });
    expect(it.risks).toContainEqual(expect.objectContaining({ level: "info", code: "db.volume.locked", message: expect.stringContaining("pgvector/pgvector:pg16") }));
    expect(vol.totals.blockers).toBe(base.totals.blockers);
  });

  it("the planHash does not depend on the key order of dbDataModes (toggle order at plan vs item order at apply)", () => {
    const f: ForeignFleet = { ...fleet, databases: [{ sourceRef: "m1", name: "m", engine: "MARIADB", version: "11", serverRef: "srv1" }, { sourceRef: "p2", name: "p", engine: "POSTGRES", serverRef: "srv1" }] };
    const a = planImport(f, { ...opts, dbDataModes: { "database:srv1:m1": "volume", "database:srv1:p2": "volume" } });
    const b = planImport(f, { ...opts, dbDataModes: { "database:srv1:p2": "volume", "database:srv1:m1": "volume" } });
    expect(b.planHash).toBe(a.planHash);
    expect(a.planHash).not.toBe(planImport(f, opts).planHash);
  });

  it("is a blocker for a non-Postgres engine and when the source reported no exact image/version", () => {
    const f: ForeignFleet = { ...fleet, databases: [{ sourceRef: "m1", name: "m", engine: "MARIADB", version: "11", serverRef: "srv1" }, { sourceRef: "p2", name: "p", engine: "POSTGRES", serverRef: "srv1" }] };
    const plan = planImport(f, { ...opts, dbDataModes: { "database:srv1:m1": "volume", "database:srv1:p2": "volume" } });
    expect(plan.items.find((i) => i.itemRef === "database:srv1:m1")!.risks).toContainEqual(expect.objectContaining({ level: "blocker", code: "db.volume.engine" }));
    expect(plan.items.find((i) => i.itemRef === "database:srv1:p2")!.risks).toContainEqual(expect.objectContaining({ level: "blocker", code: "db.volume.unknown" }));
  });
});

describe("planImport Valkey databases", () => {
  const valkeyDb = (extra: Record<string, unknown>) => ({
    ...fleet,
    apps: [],
    databases: [{ sourceRef: "v1", name: "cache", engine: "REDIS" as const, image: "valkey/valkey:9-alpine", serverRef: "srv1", ...extra }],
    volumes: [],
  });
  it("does not ask to pin a version for a Valkey database (its tag is no Redis version)", () => {
    const p = planImport(valkeyDb({ notCarried: [{ field: "engineFamily", reasonCode: "coolify_valkey", reason: "x", level: "info" }] }), opts);
    const codes = p.items.find((i) => i.itemRef === "database:srv1:v1")!.risks.map((r) => r.code);
    expect(codes).not.toContain("db.version.missing");
    expect(codes).toContain("db.notCarried.engineFamily");
  });
  it("still asks for the version of a Redis database with an unknown version", () => {
    const p = planImport(valkeyDb({ image: undefined }), opts);
    expect(p.items.find((i) => i.itemRef === "database:srv1:v1")!.risks.map((r) => r.code)).toContain("db.version.missing");
  });
});
