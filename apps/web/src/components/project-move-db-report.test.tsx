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
});
