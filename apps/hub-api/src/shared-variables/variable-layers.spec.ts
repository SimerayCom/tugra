import { allVariableRows, loadVariableLayers, loadVariableNames } from "./variable-layers";

type Db = Parameters<typeof loadVariableLayers>[0];
const row = (key: string, v: string) => ({ key, valueEnc: v });

function db(o: { team?: object[]; project?: object[]; environment?: object[]; excluded?: string[] }) {
  return {
    sharedVariable: { findMany: jest.fn(async () => o.team ?? []) },
    projectVariable: { findMany: jest.fn(async () => o.project ?? []) },
    environmentVariable: { findMany: jest.fn(async () => o.environment ?? []) },
    application: { findUnique: jest.fn(async () => ({ previewExcludeKeys: o.excluded ?? [] })) },
  };
}

const app = { teamId: "t1", environmentId: "e1" };

describe("loadVariableLayers", () => {
  it("reads the app's own team, project and environment, lowest precedence first", async () => {
    const d = db({ team: [row("A", "t")], project: [row("A", "p")], environment: [row("A", "e")] });
    const layers = await loadVariableLayers(d as unknown as Db, app);
    expect(allVariableRows(layers).map((r) => r.valueEnc)).toEqual(["t", "p", "e"]);
    // the project is matched through the app's environment AND the app's team: a project of another team never reaches the app
    expect(d.projectVariable.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { project: { teamId: "t1", environments: { some: { id: "e1" } } } } }));
    expect(d.environmentVariable.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { environmentId: "e1" } }));
  });

  it("a preview does not inherit a key its parent excludes from its project or environment; team variables still reach it", async () => {
    const d = db({ team: [row("SECRET", "t"), row("OK", "t")], project: [row("SECRET", "p")], environment: [row("SECRET", "e")], excluded: ["SECRET"] });
    const preview = await loadVariableLayers(d as unknown as Db, { ...app, isPreview: true, parentAppId: "a1" });
    expect(allVariableRows(preview).map((r) => r.valueEnc)).toEqual(["t", "t"]);
    const parent = await loadVariableLayers(d as unknown as Db, app);
    expect(allVariableRows(parent)).toHaveLength(4);
    // the names-only read hides the same rows
    expect(await loadVariableNames(d as unknown as Db, { ...app, isPreview: true, parentAppId: "a1" })).toEqual(["SECRET", "OK"]);
    expect(await loadVariableNames(d as unknown as Db, app)).toHaveLength(4);
  });
});
