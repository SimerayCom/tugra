import { mapApplication, mapDatabase, mapService, type CoolifyApp } from "./coolify-map";
import { coolifyEffectiveRunOptions } from "./coolify-run-options";
import { buildAgentView } from "./agent-coolify.mapper";
import { foreignAppToPostCreateConfig } from "../apply-map";
import { buildCoverage } from "../coverage";
import { planImport } from "../import-planner";
import { fixtureRead } from "../__fixtures__/agent-coolify.fixture";
import { buildAgentReadSql } from "../../coolify-takeover/coolify-agent-sql";
import type { ForeignFleet } from "../foreign-fleet";

const ctx = { envs: [], volumes: [] };
const image: CoolifyApp = { uuid: "a1", name: "api", build_pack: "dockerimage", docker_registry_image_name: "ghcr.io/acme/api", docker_registry_image_tag: "1", ports_exposes: "3000" };
const git: CoolifyApp = { uuid: "g1", name: "web", build_pack: "nixpacks", git_repository: "acme/web", git_branch: "main", docker_registry_image_name: "ghcr.io/acme/web", docker_registry_image_tag: "stable" };
const compose: CoolifyApp = { uuid: "c1", name: "stack", build_pack: "dockercompose", git_repository: "acme/stack", git_branch: "main" };
const TWO = "services:\n  web:\n    image: nginx\n  worker:\n    image: nginx\n";
const ONE = "services:\n  web:\n    image: nginx\n";
const fleetOf = (apps: ReturnType<typeof mapApplication>[], over: Partial<ForeignFleet> = {}): ForeignFleet => ({ servers: [], apps, databases: [], services: [], volumes: [], warnings: [], ...over }) as never;
const coverageOf = (a: ReturnType<typeof mapApplication>) =>
  buildCoverage(fleetOf([a]), { sourceKind: "coolify" } as never)?.apps[0]?.notCarried ?? [];
const codes = (a: ReturnType<typeof mapApplication>) => coverageOf(a).map((e) => e.reasonCode);

describe("GPU settings", () => {
  const gpu = (settings: Record<string, unknown>, over: Partial<CoolifyApp> = {}) =>
    foreignAppToPostCreateConfig(mapApplication({ ...image, ...over, settings: { is_gpu_enabled: true, gpu_driver: "nvidia", ...settings } }, ctx));

  it("maps to all, a count or device ids, a count winning over ids", () => {
    expect(gpu({}).gpus).toBe("all");
    expect(gpu({ gpu_count: "all" }).gpus).toBe("all");
    expect(gpu({ gpu_count: "2", gpu_device_ids: "0" }).gpus).toBe("2");
    expect(gpu({ gpu_device_ids: " 0, 1 " }).gpus).toBe("device=0,1");
  });

  it("says what cannot be carried", () => {
    expect(gpu({ gpu_driver: "amd" })).toMatchObject({ unmapped: [{ field: "gpus", reasonCode: "coolify_gpu_driver", reasonParams: { driver: "amd" } }] });
    expect(gpu({ gpu_driver: "amd" }).gpus).toBeUndefined();
    expect(gpu({ gpu_count: "0" }).unmapped[0].reasonCode).toBe("coolify_gpu_invalid");
    expect(gpu({ gpu_options: "a=b" })).toMatchObject({ gpus: "all", unmapped: [{ field: "gpuOptions", reasonCode: "coolify_gpu_options" }] });
    expect(codes(mapApplication({ ...compose, settings: { is_gpu_enabled: true } }, ctx))).toContain("coolify_gpu_compose");
    const clustered = { ...mapApplication({ ...image, settings: { is_gpu_enabled: true } }, ctx), replicas: 3 };
    expect(foreignAppToPostCreateConfig(clustered).unmapped.map((u) => u.reasonCode)).toContain("coolify_gpu_cluster");
  });

  it("wins over --gpus in the run options", () => {
    const a = mapApplication({ ...image, settings: { is_gpu_enabled: true, gpu_count: "1" } }, ctx);
    expect(foreignAppToPostCreateConfig(a, { runOptions: "--init --gpus all", unmapped: [] })).toMatchObject({ gpus: "1", dockerOptions: "--init" });
    expect(foreignAppToPostCreateConfig(a, { runOptions: "--gpus all", unmapped: [] }).dockerOptions).toBeUndefined();
  });

  it("without settings, several devices move to the GPU setting and a single --gpus stays a run option", () => {
    const a = mapApplication(image, ctx);
    expect(foreignAppToPostCreateConfig(a, { runOptions: "--gpus device=0,1 --init", unmapped: [] })).toMatchObject({ gpus: "device=0,1", dockerOptions: "--init" });
    const one = foreignAppToPostCreateConfig(a, { runOptions: "--gpus all", unmapped: [] });
    expect(one.dockerOptions).toBe("--gpus all");
    expect(one.gpus).toBeUndefined();
  });

  it("reads Docker's quoted forms from the run options", () => {
    expect(coolifyEffectiveRunOptions(`--gpus '"device=0,1"'`).flags).toBe("--gpus device=0,1");
    expect(coolifyEffectiveRunOptions(`--gpus="2"`).flags).toBe("--gpus 2");
    expect(coolifyEffectiveRunOptions(`--gpus "all"`).flags).toBe("--gpus all");
  });
});

describe("registry push", () => {
  it("is listed with image and tag for a Git build, and never switched on by the import", () => {
    const a = mapApplication(git, ctx);
    expect(coverageOf(a)).toEqual([expect.objectContaining({ field: "registryPush", level: "warn", reasonCode: "coolify_registry_push", reasonParams: { image: "ghcr.io/acme/web:stable" } })]);
    expect(JSON.stringify(foreignAppToPostCreateConfig(a, undefined))).not.toMatch(/push/i);
  });

  it("an image or compose app pushes nothing", () => {
    for (const row of [image, { ...compose, docker_registry_image_name: "ghcr.io/acme/x" }]) {
      expect((mapApplication(row, ctx).notCarried ?? []).map((n) => n.field)).not.toContain("registryPush");
    }
  });
});

describe("deploy hooks of a compose app", () => {
  const map = (over: Partial<CoolifyApp>) => mapApplication({ ...compose, docker_compose_raw: TWO, pre_deployment_command: "migrate", ...over }, ctx);

  it("knows the service when the commands name one, or the file has only one", () => {
    expect(map({ pre_deployment_command_container: "worker" }).composeHookService).toBe("worker");
    expect(map({ docker_compose_raw: ONE }).composeHookService).toBe("web");
    const a = map({ post_deployment_command: "warm", pre_deployment_command_container: "web", post_deployment_command_container: "web" });
    expect(a.composeHookService).toBe("web");
    expect(codes(a)).toEqual(["coolify_deploy_hooks"]);
    expect(foreignAppToPostCreateConfig(a, { hooks: { before: "migrate" }, unmapped: [] }).deployHooks).toEqual({ before: "migrate", after: null, service: "web" });
  });

  it("keeps the warning when the names differ, are missing or do not resolve", () => {
    for (const over of [
      {},
      { pre_deployment_command_container: "nope" },
      { post_deployment_command: "warm", pre_deployment_command_container: "web", post_deployment_command_container: "worker" },
      { post_deployment_command: "warm", pre_deployment_command_container: "web" },
      { pre_deployment_command_container: "web", docker_compose_raw: null },
    ]) {
      const a = map(over);
      expect(a.composeHookService).toBeUndefined();
      expect(codes(a)).toContain("coolify_deploy_hooks_compose");
    }
  });
});

describe("log drains", () => {
  it("lists an app, a database and a service member that ship their logs", () => {
    expect(coverageOf(mapApplication({ ...image, settings: { is_log_drain_enabled: true } }, ctx))).toEqual([expect.objectContaining({ field: "logDrain", level: "warn", reasonCode: "coolify_log_drain" })]);
    const db = mapDatabase({ uuid: "d", name: "pg", database_type: "standalone-postgresql", image: "postgres:16", is_log_drain_enabled: true }, ctx as never);
    expect(db.notCarried).toEqual([expect.objectContaining({ field: "logDrain", reasonCode: "coolify_db_log_drain" })]);
    const svc = mapService({ uuid: "s", name: "shop", docker_compose_raw: ONE, applications: [{ uuid: "m", name: "web", image: "nginx", is_log_drain_enabled: true }] }, {});
    expect(svc.logDrainMembers).toEqual(["web"]);
    const entries = buildCoverage(fleetOf([], { services: [svc] }), { sourceKind: "coolify" } as never)!.apps[0].notCarried;
    expect(entries).toContainEqual(expect.objectContaining({ field: "logDrain", reasonCode: "coolify_service_log_drain", reasonParams: { members: "web" } }));
  });
});

describe("an app that uses none of these settings", () => {
  it("maps and plans byte for byte as before", () => {
    const off = { is_gpu_enabled: false, gpu_driver: "nvidia", gpu_count: null, gpu_device_ids: null, gpu_options: null, is_log_drain_enabled: false };
    const plain = mapApplication({ ...image, settings: {} }, ctx);
    const switchedOff = mapApplication({ ...image, settings: off }, ctx);
    expect(JSON.stringify(switchedOff)).toBe(JSON.stringify(plain));
    expect(JSON.stringify(planImport(fleetOf([switchedOff]), { sourceKind: "coolify" } as never))).toBe(JSON.stringify(planImport(fleetOf([plain]), { sourceKind: "coolify" } as never)));
  });
});

describe("the agent read", () => {
  it("selects the new columns through the row's JSON, so a version without one still reads", () => {
    const sql = buildAgentReadSql();
    for (const c of ["gpu_driver", "gpu_count", "gpu_device_ids", "gpu_options", "pre_deployment_command_container", "post_deployment_command_container", "is_log_drain_enabled"]) expect(sql).toContain(c);
    expect(sql).not.toMatch(/\bt\.(gpu_|is_log_drain|pre_deployment|post_deployment)/);
  });

  it("hands the settings to the mapper only when they are switched on", () => {
    const view = (settings: Record<string, unknown>) => {
      const read = fixtureRead();
      const sections = new Map(read.sections);
      const rows = (sections.get("app_settings") as Array<Record<string, unknown>>).map((r) => ({ ...r }));
      Object.assign(rows[0], settings);
      sections.set("app_settings", rows);
      const appId = String(rows[0].application_id);
      const uuid = (sections.get("applications") as Array<{ id: unknown; uuid: string }>).find((a) => String(a.id) === appId)!.uuid;
      return buildAgentView({ ...read, sections }, "s").route(`/applications/${uuid}`) as CoolifyApp;
    };
    expect(view({ is_gpu_enabled: true, gpu_count: "2", gpu_options_present: true, is_log_drain_enabled: true }).settings).toMatchObject({ is_gpu_enabled: true, gpu_count: "2", gpu_options_present: true, is_log_drain_enabled: true });
    expect(view({ is_gpu_enabled: false, gpu_driver: "nvidia", gpu_options_present: false, is_log_drain_enabled: false }).settings).not.toHaveProperty("is_gpu_enabled");
  });
});
