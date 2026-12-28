/** A project's settings from a file: what the hub answers, and what the screen makes of it. */
export interface ProjectFileItem {
  kind: "project" | "environment" | "app" | "database";
  ref: string | null;
  environment: string | null;
  name: string;
  action: "create" | "change" | "none" | "blocked";
  changes: { path: string; from: string | null; to: string | null }[];
  notes: { code: string; path: string; message?: string }[];
  kept: string[];
  needs: { kind: string; name: string }[];
}
export interface ProjectFileOnlyHere {
  ref: string;
  kind: "app" | "database" | "task";
  environment: string;
  name: string;
  app: string | null;
}
export interface ProjectFilePlan {
  fingerprint: string;
  changes: boolean;
  fileProject: string | null;
  items: ProjectFileItem[];
  onlyHere: ProjectFileOnlyHere[];
}
export interface ProjectFileInput {
  projectId: string;
  file: string;
  serverId?: string;
}
export interface ProjectFileResult {
  items: {
    kind: ProjectFileItem["kind"];
    environment: string | null;
    name: string;
    id: string | null;
    status: "created" | "changed" | "unchanged" | "failed" | "blocked";
    written: string[];
    problems: { paths: string[]; error: string }[];
    warnings: string[];
  }[];
  deleted: { ref: string; kind: ProjectFileOnlyHere["kind"]; name: string; status: "deleted" | "failed" | "skipped"; error?: string }[];
  complete: boolean;
}

/** What the hub takes as one file. */
export const MAX_PROJECT_FILE_BYTES = 1024 * 1024;

/** The resources with something to say, and how many have nothing. */
export function split(plan: ProjectFilePlan): { shown: ProjectFileItem[]; same: number } {
  const shown = plan.items.filter((i) => i.action !== "none" || i.notes.length > 0 || i.needs.length > 0);
  return { shown, same: plan.items.filter((i) => (i.kind === "app" || i.kind === "database") && !shown.includes(i)).length };
}

/** A new resource whose server is not known here waits for one from the person. */
export const needsServer = (plan: ProjectFilePlan): boolean => plan.items.some((i) => i.notes.some((n) => n.code === "server_unknown"));

/** The names under each kind of value that has to be entered. */
export function needsByKind(needs: ProjectFileItem["needs"]): [string, string[]][] {
  const out = new Map<string, string[]>();
  for (const n of needs) out.set(n.kind, [...(out.get(n.kind) ?? []), n.name]);
  return [...out];
}
