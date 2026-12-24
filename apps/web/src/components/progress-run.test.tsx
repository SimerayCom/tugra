import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { bulkOpAsJob, ProgressRun } from "./progress-run";
import type { FleetJob } from "../lib/types";

afterEach(cleanup);

describe("ProgressRun", () => {
  it("shows a staged run in its order with canary and group headings, and why it stopped", () => {
    const job: FleetJob = {
      id: "j", kind: "patch-apply", createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), total: 3, done: 2, failed: 0, skipped: [],
      stages: [["a"], ["b"], ["c"]], haltedReason: "b: 3 of 5 containers running",
      items: [
        { serverId: "a", state: "done", stage: 0 },
        { serverId: "b", state: "done", stage: 1 },
        { serverId: "c", state: "halted", stage: 2 },
      ],
    };
    render(<I18nProvider><ProgressRun job={job} nameOf={(id) => `srv-${id}`} resultOf={() => null} /></I18nProvider>);
    expect(screen.getByText("Canary")).toBeTruthy();
    expect(screen.getByText("Group 1")).toBeTruthy();
    expect(screen.getByTestId("progress-halted").textContent).toContain("3 of 5 containers running");
    expect(screen.getByText("Not started (the run stopped)")).toBeTruthy();
  });
});

describe("bulkOpAsJob", () => {
  it("ends a finished run at its last task's end, not at the moment it is read", () => {
    const job = bulkOpAsJob(
      { id: "o", command: "uptime", tasks: [
        { id: "1", serverId: "a", status: "DONE", exitCode: 0, output: null, finishedAt: "2026-01-01T00:00:05.000Z" },
        { id: "2", serverId: "b", status: "FAILED", exitCode: 1, output: null, finishedAt: "2026-01-01T00:00:09.000Z" },
      ] },
      "2026-01-01T00:00:00.000Z",
    );
    expect(job.finishedAt).toBe("2026-01-01T00:00:09.000Z");
  });
});
