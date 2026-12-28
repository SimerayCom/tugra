/**
 * The only door from error tracking to the system it runs in. Another system gives its own answers to these questions, and the rest of this
 * folder and of connectors/ works there as it is (boundary.spec.ts keeps it that way).
 */
export const ERROR_HOST = Symbol("ERROR_HOST");
export interface ErrorHost {
  /** Refuses (403, or 404 when there is none) who may not read and set up the errors of this app. */
  requireApp(userId: string, appId: string): Promise<void>;
  /** The same for what belongs to a team and to no app. `change`: connect a service, change or delete what is connected. */
  requireTeam(userId: string, teamId: string, to: "read" | "change"): Promise<void>;
  /** Everything this user may read errors of: teams as a whole, and apps with their names and teams. */
  readable(userId: string): Promise<{ teamIds: string[]; apps: Map<string, { name: string; teamId: string }> }>;
  /** When which of these commits went live in the app. One that never did is left out. */
  deployments(appId: string, commits: readonly string[]): Promise<Map<string, { id: string; at: Date }>>;
  encrypt(plain: string): string;
  decrypt(sealed: string): string;
  /** `target`: the id of what was changed. */
  record(entry: { actor: string; action: string; target: string; teamId?: string; meta?: Record<string, unknown> }): Promise<void>;
}
