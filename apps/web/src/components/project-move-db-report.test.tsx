import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import React from "react";
import type { ProjectMoveReport } from "@tugra/shared";
import { I18nProvider } from "../i18n/provider";
import { ProjectMoveDbReport } from "./project-move-db-report";

afterEach(cleanup);
const show = (report: Partial<ProjectMoveReport>) =>
  render(
    <I18nProvider>
      <ProjectMoveDbReport report={{ checks: [], dns: [], warnings: [], ...report }} />
    </I18nProvider>,
  );

describe("ProjectMoveDbReport: point-in-time recovery", () => {
  it("says recovery is on again with the base backup and the carried schedule", () => {
    show({ pitr: [{ itemRef: "d1", name: "main-db", state: "active", baseBackup: "taken", baseSchedule: "carried" }] });
    const row = screen.getByTestId("project-move-pitr-d1");
    expect(row.textContent).toContain("main-db: recovery is on again for the new database.");
    expect(row.textContent).toContain("A fresh base backup was taken.");
    expect(row.textContent).toContain("The base backup schedule runs on the new database.");
  });

  it("says exactly why it could not be switched on and what to click", () => {
    show({ pitr: [{ itemRef: "d1", name: "main-db", state: "not_enabled", baseBackup: "skipped", baseSchedule: "not_set", reason: "capability_missing", detail: "backup" }] });
    const row = screen.getByTestId("project-move-pitr-d1");
    expect(row.textContent).toContain("recovery is not on for the new database");
    expect(row.textContent).toContain("no backup capability");
    expect(row.textContent).toContain("press Enable PITR");
    expect(row.textContent).not.toContain("A fresh base backup");
    expect(row.textContent).toContain("was not set up");
  });

  it("a failed base backup tells where to take one", () => {
    show({ pitr: [{ itemRef: "d1", name: "x", state: "active", baseBackup: "failed", baseSchedule: "none" }] });
    expect(screen.getByTestId("project-move-pitr-d1").textContent).toContain("The base backup failed.");
    expect(screen.getByTestId("project-move-pitr-d1").textContent).not.toContain("schedule");
  });

  it("shows nothing for a report without it", () => {
    show({});
    expect(screen.queryByTestId("project-move-db-report")).toBeNull();
  });

  it("shows each database's data check: ok with the totals, and a mismatch with each difference and its sampled label", () => {
    show({
      consistency: [
        {
          itemRef: "d1",
          name: "main-db",
          databases: [
            { database: "app", state: "ok", tablesFull: 12, tablesSampled: 2, rows: 500, tables: [] },
            {
              database: "sidecar",
              state: "data_differs",
              tablesFull: 3,
              tablesSampled: 1,
              rows: 20,
              tables: [
                { table: "public.orders", kind: "count", source: "120", copy: "119", sampled: false },
                { table: "public.events", kind: "content", source: "9000000", copy: "9000000", sampled: true },
                { table: "public.gone", kind: "missing", source: "4", copy: null, sampled: false },
                { table: "public.seq", kind: "sequence", source: "5", copy: "9", sampled: false },
              ],
            },
          ],
        },
      ],
    });
    expect(screen.getByTestId("project-move-consistency-d1-app").textContent).toContain("12 tables checked completely, 2 large tables checked by sample (their row counts are exact)");
    const bad = screen.getByTestId("project-move-consistency-d1-sidecar").textContent!;
    expect(bad).toContain("sidecar: the data differs.");
    expect(bad).toContain("public.orders: 120 rows on the old, 119 on the new");
    expect(bad).toContain("public.events: the same number of rows, but their content differs (checked by sample)");
    expect(bad).toContain("public.gone: not on the new server (4 rows on the old)");
    expect(bad).toContain("public.seq: sequence at 5 on the old, 9 on the new");
  });

  it("a check that compared every row says so (no table was checked by sample)", () => {
    show({ consistency: [{ itemRef: "d1", name: "main-db", databases: [{ database: "app", state: "ok", tablesFull: 12, tablesSampled: 0, rows: 500, tables: [] }] }] });
    const text = screen.getByTestId("project-move-consistency-d1-app").textContent!;
    expect(text).toContain("every row of every table match (12 tables checked row by row)");
    expect(text).not.toContain("by sample");
  });

  it("a missing database and a schema difference are said in words", () => {
    show({ consistency: [{ itemRef: "d1", name: "x", databases: [{ database: "a", state: "missing", tablesFull: 0, tablesSampled: 0, rows: 0, tables: [] }, { database: "b", state: "schema_differs", tablesFull: 1, tablesSampled: 0, rows: 0, tables: [{ table: "vector", kind: "extension", source: "0.7.0@public", copy: "0.8.0@public", sampled: false }] }] }] });
    expect(screen.getByTestId("project-move-consistency-d1-a").textContent).toContain("not on the new server");
    expect(screen.getByTestId("project-move-consistency-d1-b").textContent).toContain("the schema or an extension's version differs");
    expect(screen.getByTestId("project-move-consistency-d1-b").textContent).toContain("Extension vector: 0.7.0@public on the old, 0.8.0@public on the new");
  });

  it("says which roles are missing on the new database, and that privileges are not part of a backup", () => {
    show({ roles: [{ itemRef: "d1", name: "main-db", state: "partial", missing: ["app_user", "reader"], errors: 2 }] });
    const row = screen.getByTestId("project-move-roles-d1").textContent!;
    expect(row).toContain("some roles did not arrive");
    expect(row).toContain("Missing: app_user, reader");
    expect(row).toContain("2 statements failed");
    expect(row).toContain("Privileges on tables and other objects are not part of a backup");
  });

  it("a complete set of roles says so", () => {
    show({ roles: [{ itemRef: "d1", name: "main-db", state: "applied", missing: [], errors: 0 }] });
    expect(screen.getByTestId("project-move-roles-d1").textContent).toContain("every role of the old database server is on the new one");
    expect(screen.getByTestId("project-move-roles-d1").textContent).not.toContain("Missing:");
  });

  it("says whether the copy holds the source's backup jobs, and which are missing when the source keeps its own", () => {
    show({ jobs: [{ itemRef: "d1", name: "main-db", state: "kept_on_source", reasons: ["backup_not_set", "base_not_set"] }, { itemRef: "d2", name: "other", state: "moved", reasons: [] }] });
    expect(screen.getByTestId("project-move-jobs-d1").textContent).toContain("the old database keeps its own: backup schedule, base backup schedule");
    expect(screen.getByTestId("project-move-jobs-d2").textContent).toContain("the new database holds its backup schedule");
  });
});
