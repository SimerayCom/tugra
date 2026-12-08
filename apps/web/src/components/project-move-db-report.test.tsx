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

  it("shows each database's data check: ok with the counts, and a mismatch with the tables and their counts, estimated ones labelled", () => {
    show({
      consistency: [
        {
          itemRef: "d1",
          name: "main-db",
          databases: [
            { database: "app", state: "ok", tablesExact: 12, tablesEstimated: 2, tables: [] },
            { database: "sidecar", state: "rows_differ", tablesExact: 3, tablesEstimated: 1, tables: [{ table: "public.orders", source: 120, copy: 119, estimated: false }, { table: "public.events", source: 9000000, copy: null, estimated: true }] },
          ],
        },
      ],
    });
    expect(screen.getByTestId("project-move-consistency-d1-app").textContent).toContain("the schema and every table match (12 tables counted exactly, 2 large tables compared by estimate)");
    const bad = screen.getByTestId("project-move-consistency-d1-sidecar").textContent!;
    expect(bad).toContain("sidecar: the rows differ.");
    expect(bad).toContain("public.orders: 120 rows on the old, 119 on the new");
    expect(bad).toContain("public.events: about 9000000 rows on the old, about none on the new (estimated: the table is large)");
  });

  it("a missing database and a schema difference are said in words", () => {
    show({ consistency: [{ itemRef: "d1", name: "x", databases: [{ database: "a", state: "missing", tablesExact: 0, tablesEstimated: 0, tables: [] }, { database: "b", state: "schema_differs", tablesExact: 1, tablesEstimated: 0, tables: [] }] }] });
    expect(screen.getByTestId("project-move-consistency-d1-a").textContent).toContain("not on the new server");
    expect(screen.getByTestId("project-move-consistency-d1-b").textContent).toContain("the schema differs");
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
});
