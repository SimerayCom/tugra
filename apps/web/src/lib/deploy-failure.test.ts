import { describe, expect, it } from "vitest";
import apps from "../i18n/locales/en/apps.json";
import { failureFix, failureTextKey } from "./deploy-failure";
import type { DeploymentFailure } from "./types";

const strings = apps as unknown as Record<string, string>;
const CODES: Exclude<DeploymentFailure["code"], null>[] = ["build_oom", "build_failed", "app_exited", "source_not_found", "registry_login", "health_check", "port_problem", "missing_env", "disk_full", "interrupted"];
const DETAILS = ["repository", "branch", "commit", "folder", "dockerfile", "file", "image", "port_taken", "port_local", "port_other", "rate_limit", "of_a_newer_hub", null];
const git = { id: "a1", serverId: "s1", source: "GIT", isPreview: false };

describe("the failure box", () => {
  it("has a sentence and steps for every cause and detail, and a label for every fix", () => {
    for (const code of [...CODES, null])
      for (const detail of DETAILS) {
        const key = failureTextKey({ code, detail });
        expect(strings[`depWhy_${key}`], key).toBeTruthy();
        expect(strings[`depDo_${key}_1`], key).toBeTruthy();
        if (code && code !== "interrupted") expect(strings[`depDo_${key}_2`], key).toBeTruthy();
      }
    for (const code of CODES)
      for (const app of [git, { ...git, source: "COMPOSE" }, { ...git, source: "COMPOSE", composePath: "compose.yml" }, { ...git, isPreview: true }, { ...git, source: "IMAGE" }, { ...git, buildServerId: "s2" }]) {
        const fix = failureFix(code, app);
        if (fix) expect(strings[fix.labelKey.replace("apps.", "")], fix.labelKey).toBeTruthy();
      }
    for (const s of ["previous", "newer", "this", "running", "down", "none", "offline", "unknown"]) expect(strings[`depServing_${s}`]).toBeTruthy();
    for (const s of ["no_earlier", "other_server", "image_gone"]) expect(strings[`depNoRollback_${s}`]).toBeTruthy();
  });

  it("links the place where the cause is fixed, and never a card the app does not have", () => {
    expect(failureFix("build_oom", git)?.href).toBe("/apps/a1?section=build");
    expect(failureFix("health_check", git)?.href).toBe("/apps/a1?section=health-resources");
    expect(failureFix("disk_full", git)?.href).toBe("/servers/s1?tab=maintenance#cleanup-card");
    expect(failureFix("health_check", { ...git, source: "COMPOSE" })?.labelKey).toBe("apps.depFix_compose");
    expect(failureFix("health_check", { ...git, source: "COMPOSE", composePath: "c.yml" })).toBeNull();
    expect(failureFix("port_problem", { ...git, isPreview: true })).toBeNull();
    // the login fields exist where an image or a compose file is entered by hand
    expect(failureFix("registry_login", { ...git, source: "IMAGE" })?.href).toBe("/apps/a1?section=build");
    expect(failureFix("registry_login", { ...git, source: "COMPOSE" })?.href).toBe("/apps/a1?section=build");
    expect(failureFix("registry_login", git)).toBeNull();
    expect(failureFix("registry_login", { ...git, source: "COMPOSE", composePath: "c.yml" })).toBeNull();
    // the build server's disk can be the full one
    expect(failureFix("disk_full", { ...git, buildServerId: "s2" })).toEqual({ labelKey: "apps.depFix_disk_full_two", href: "/servers" });
    for (const code of ["build_failed", "app_exited", "interrupted", null] as const) expect(failureFix(code, git)).toBeNull();
  });
});
