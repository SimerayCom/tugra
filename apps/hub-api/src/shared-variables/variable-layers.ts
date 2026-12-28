import type { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";

/** A stored variable: its name and its ciphertext. */
export interface VariableRow {
  key: string;
  valueEnc: string;
  /** Used by deploys, never returned: hidden in logs from everybody. */
  writeOnly?: boolean;
}

/** The variables an app inherits, each layer sorted by key. A later layer wins over an earlier one; the app's own env wins over all three. */
export interface VariableLayers {
  team: VariableRow[];
  project: VariableRow[];
  environment: VariableRow[];
}

type Db = Pick<PrismaService | Prisma.TransactionClient, "sharedVariable" | "projectVariable" | "environmentVariable" | "application">;
/** The columns of an app that decide what it inherits. */
export interface VariableTarget {
  teamId: string;
  environmentId: string;
  isPreview?: boolean;
  parentAppId?: string | null;
}

/**
 * The variables an app inherits from its team, its project and its environment. The ONE read behind the deploy env, the log mask and the change
 * check (`loadVariableNames` is its names-only twin), so none of them can miss a layer. A preview does not inherit, from its project or environment, a key its parent
 * excludes from previews. Team variables are left as they always were: every preview gets them, and running previews may rely on that.
 */
export async function loadVariableLayers(db: Db, app: VariableTarget): Promise<VariableLayers> {
  const read = { select: { key: true, valueEnc: true, writeOnly: true }, orderBy: { key: "asc" } } as const;
  const [team, project, environment] = await Promise.all([
    db.sharedVariable.findMany({ where: teamRows(app), ...read }),
    db.projectVariable.findMany({ where: projectRows(app), ...read }),
    db.environmentVariable.findMany({ where: environmentRows(app), ...read }),
  ]);
  const visible = await previewFilter(db, app, project.length + environment.length > 0);
  return { team, project: project.filter(visible), environment: environment.filter(visible) };
}

/** The names of the same variables, unsorted and possibly repeated. No ciphertext is read. */
export async function loadVariableNames(db: Db, app: VariableTarget): Promise<string[]> {
  const select = { key: true } as const;
  const [team, project, environment] = await Promise.all([
    db.sharedVariable.findMany({ where: teamRows(app), select }),
    db.projectVariable.findMany({ where: projectRows(app), select }),
    db.environmentVariable.findMany({ where: environmentRows(app), select }),
  ]);
  const visible = await previewFilter(db, app, project.length + environment.length > 0);
  return [...team, ...[...project, ...environment].filter(visible)].map((r) => r.key);
}

const teamRows = (app: VariableTarget) => ({ teamId: app.teamId });
const projectRows = (app: VariableTarget) => ({ project: { teamId: app.teamId, environments: { some: { id: app.environmentId } } } });
const environmentRows = (app: VariableTarget) => ({ environmentId: app.environmentId });

async function previewFilter(db: Db, app: VariableTarget, any: boolean): Promise<(r: { key: string }) => boolean> {
  if (!any || !app.isPreview || !app.parentAppId) return () => true;
  const parent = await db.application.findUnique({ where: { id: app.parentAppId }, select: { previewExcludeKeys: true } });
  const hidden = new Set(parent?.previewExcludeKeys ?? []);
  return (r) => !hidden.has(r.key);
}

/** Every row of every layer, lowest precedence first (a key may appear more than once). */
export const allVariableRows = (l: VariableLayers): VariableRow[] => [...l.team, ...l.project, ...l.environment];
