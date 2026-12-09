import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import React from "react";
import type { ProjectMoveDowntime } from "@tugra/shared";
import { I18nProvider } from "../i18n/provider";
import { ProjectMoveDowntimeReport, durationParts } from "./project-move-downtime";

afterEach(cleanup);
const show = (downtime: ProjectMoveDowntime) =>
  render(
    <I18nProvider>
      <ProjectMoveDowntimeReport downtime={downtime} />
    </I18nProvider>,
  );
const T = "2026-12-15T10:00:00.000Z";

describe("ProjectMoveDowntimeReport", () => {
  it("shows the seconds each stopped app was down, the whole move and the database freeze", () => {
    show({
      apps: [{ itemRef: "a1", name: "web", stoppedAt: T, servedAt: T, seconds: 42 }],
      totalSeconds: 42,
      databaseFreeze: { startedAt: T, endedAt: T, seconds: 125 },
    });
    expect(screen.getByTestId("project-move-downtime-a1").textContent).toContain("web");
    expect(screen.getByTestId("project-move-downtime-a1").textContent).toContain("42 s");
    expect(screen.getByTestId("project-move-downtime-total").textContent).toContain("42 s");
    expect(screen.getByTestId("project-move-downtime-freeze").textContent).toContain("2 min 5 s");
  });

  it("an app that has not served again says so instead of a number", () => {
    show({ apps: [{ itemRef: "a1", name: "web", stoppedAt: T, servedAt: null, seconds: null }], totalSeconds: null, databaseFreeze: { startedAt: T, endedAt: null, seconds: null } });
    expect(screen.getByTestId("project-move-downtime-a1").textContent).toContain("has not served again");
    expect(screen.queryByTestId("project-move-downtime-total")).toBeNull();
    expect(screen.getByTestId("project-move-downtime-freeze").textContent).toContain("not over");
  });

  it("a move that stopped no app shows only the freeze", () => {
    show({ apps: [], totalSeconds: null, databaseFreeze: { startedAt: T, endedAt: T, seconds: 9 } });
    expect(screen.queryByTestId("project-move-downtime-total")).toBeNull();
    expect(screen.getByTestId("project-move-downtime-freeze").textContent).toContain("9 s");
  });

  it("splits seconds into hours, minutes and seconds", () => {
    expect(durationParts(0)).toEqual({ h: 0, m: 0, s: 0 });
    expect(durationParts(3725)).toEqual({ h: 1, m: 2, s: 5 });
  });
});
