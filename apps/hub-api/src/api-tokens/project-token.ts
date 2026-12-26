import { SetMetadata } from "@nestjs/common";
import { SCOPES, type Scope } from "./scopes";

/** What a token limited to one project may hold. Anything else is refused when it is made. */
export const PROJECT_TOKEN_SCOPES = ["read", "read:logs"] as const satisfies readonly Scope[];

/**
 * The fields such a token gets, per kind of answer. An allow list, so a field added to a view later stays out until somebody adds it here:
 * connection details, commands, headers, mounts, webhook data and the values in a configuration diff are not in it.
 */
export const PROJECT_TOKEN_FIELDS = {
  project: ["id", "teamId", "name", "isDefault", "environments", "color", "createdAt"],
  application: [
    "id", "name", "description", "source", "status", "containerHealth", "image", "imageUpdate", "gitBranch", "gitCommit", "templateSlug", "teamId", "serverId", "projectId", "projectName", "environmentId",
    "environmentName", "domain", "extraDomains", "https", "url", "links", "certDomains", "certNotAfter", "containerPort", "hostPort", "replicas", "memoryMb", "cpus", "autoDeploy", "isPreview", "prNumber",
    "tags", "createdAt", "updatedAt",
  ],
  database: [
    "id", "name", "engine", "version", "image", "status", "teamId", "serverId", "projectId", "projectName", "environmentId", "environmentName", "memoryMb", "cpus", "backupSupported", "backupEnabled",
    "backupIntervalHours", "backupCron", "backupRetention", "backupRetentionDays", "verifyEnabled", "lastVerifiedAt", "pitrEnabled", "dataLayoutWarning", "tags", "createdAt",
  ],
  deployment: [
    "id", "appId", "status", "kind", "logs", "hasLogs", "exitCode", "imageTag", "imageDigest", "durationMs", "trigger", "commitSha", "commitMessage", "startedAt", "buildFinishedAt", "createdAt", "failureReason",
    "rollbackable",
  ],
} as const;

/** The lists inside an answer, by the field that holds them: their rows get an allow list too. */
const NESTED_FIELDS: Record<string, readonly string[]> = {
  environments: ["id", "name", "isDefault", "appCount", "dbCount", "statusCount", "runningCount", "failedCount", "resources", "createdAt"],
  resources: ["id", "name", "kind", "source", "status", "url", "tags", "engine", "templateSlug", "image", "domain"],
};

export interface ProjectTokenAccess {
  /** Needs "Allow reading logs" on the token. */
  logs?: boolean;
  /** Which fields of the answer are kept; without it the handler's answer is already safe as it is. */
  view?: keyof typeof PROJECT_TOKEN_FIELDS;
}

export const PROJECT_TOKEN_ACCESS = "project_token_access";

/**
 * Opens a route to a token limited to one project. A route without it refuses such a token (ApiAuthGuard), so a new route is closed until
 * somebody decides otherwise. The route must resolve access through TeamAccessService: that is what keeps the answer inside the project.
 */
export const ProjectTokenAccess = (access: ProjectTokenAccess = {}) => SetMetadata(PROJECT_TOKEN_ACCESS, access);

/** Keep only the allowed fields of a row, or of every row of a list. */
export function projectTokenView(body: unknown, view: ProjectTokenAccess["view"]): unknown {
  if (!view || body === null || typeof body !== "object") return body;
  if (Array.isArray(body)) return body.map((row) => projectTokenView(row, view));
  return pick(body, PROJECT_TOKEN_FIELDS[view]);
}

function pick(row: object, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row)
      .filter(([k]) => fields.includes(k))
      .map(([k, v]) => [k, NESTED_FIELDS[k] && Array.isArray(v) ? v.map((x) => pick(x as object, NESTED_FIELDS[k])) : v]),
  );
}

/** The stored grants of a project token, read with care: a value this version does not know grants nothing. */
export function knownProjectScopes(stored: readonly string[]): Scope[] {
  return PROJECT_TOKEN_SCOPES.filter((s) => stored.includes(s) && SCOPES.includes(s));
}
