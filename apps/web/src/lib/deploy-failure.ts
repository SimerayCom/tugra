import type { DeploymentFailure } from "./types";

/** What the failure box needs to know about the app to pick the place where its cause is fixed. */
export interface FailureAppFacts {
  id: string;
  serverId: string;
  source: string;
  isPreview: boolean;
  gitUrl?: string | null;
  buildServerId?: string | null;
  composePath?: string | null;
}

export interface FailureFix {
  labelKey: string;
  href: string;
}

/**
 * The one place that fixes a cause, or null when no setting does (the primary button is then Redeploy). A card the app does not have is
 * never linked: a compose app keeps its ports, health checks and build in its own file, a preview takes its settings from its parent.
 */
export function failureFix(code: DeploymentFailure["code"], app: FailureAppFacts): FailureFix | null {
  if (code === "disk_full") {
    // with a build server either of the two disks can be the full one: the log line says which, the list leads to both
    const two = !!app.buildServerId && app.buildServerId !== app.serverId;
    return two ? { labelKey: "apps.depFix_disk_full_two", href: "/servers" } : { labelKey: "apps.depFix_disk_full", href: `/servers/${app.serverId}?tab=maintenance#cleanup-disk` };
  }
  if (!code || app.isPreview) return null;
  const compose = app.source === "COMPOSE";
  const section = (s: string) => `/apps/${app.id}?section=${s}`;
  const composeFile: FailureFix | null = compose && !app.composePath ? { labelKey: "apps.depFix_compose", href: `/apps/${app.id}` } : null; // from git: the file is in the repository
  switch (code) {
    case "build_oom":
      return compose ? null : { labelKey: "apps.depFix_build_oom", href: section("build") };
    case "source_not_found":
      return composeFile ?? { labelKey: "apps.depFix_source_not_found", href: section("build") };
    case "registry_login":
      // an app with a repository has only the repository's own login on its card
      return app.source === "GIT" || (compose && app.composePath) ? null : { labelKey: "apps.depFix_registry_login", href: section("build") };
    case "missing_env":
      return { labelKey: "apps.depFix_missing_env", href: section("environment") };
    case "health_check":
      return compose ? composeFile : { labelKey: "apps.depFix_health_check", href: section("health-resources") };
    case "port_problem":
      return compose ? composeFile : { labelKey: "apps.depFix_port_problem", href: section("domains") };
    default:
      return null;
  }
}

/** The locale keys of the sentence and the steps: the detail's own when it has one, else the cause's. */
const WITH_DETAIL = new Set(["source_not_found.repository", "source_not_found.branch", "source_not_found.commit", "source_not_found.folder", "source_not_found.dockerfile", "source_not_found.file", "source_not_found.image", "port_problem.port_taken", "port_problem.port_local", "port_problem.port_other", "registry_login.rate_limit"]);
export function failureTextKey(f: Pick<DeploymentFailure, "code" | "detail">): string {
  if (!f.code) return "unknown";
  return f.detail && WITH_DETAIL.has(`${f.code}.${f.detail}`) ? `${f.code}_${f.detail}` : f.code;
}
