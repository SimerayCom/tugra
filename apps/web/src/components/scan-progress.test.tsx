import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import type { FleetJob } from "../lib/types";
import { ScanProgress } from "./scan-progress";

afterEach(cleanup);

const at = "2026-01-01T00:00:00.000Z";
const show = (job: Partial<FleetJob>, onClose = vi.fn()) => {
  const full: FleetJob = { id: "j1", kind: "server-scan", createdAt: at, total: 2, done: 0, failed: 0, skipped: [], items: [], ...job };
  render(<I18nProvider><ScanProgress job={full} nameOf={(id) => `edge-${id}`} onClose={onClose} /></I18nProvider>);
  return onClose;
};

describe("bulk scan progress", () => {
  it("shows each server's outcome and stays until closed", () => {
    const onClose = show({
      finishedAt: at, done: 2, failed: 1,
      items: [{ serverId: "a", state: "done", result: { containers: 1 } }, { serverId: "b", state: "failed", result: { error: "agent offline" } }],
    });
    expect(screen.getByText("Finished: 2 of 2")).toBeTruthy();
    expect(screen.getByText("edge-a")).toBeTruthy();
    expect(screen.getByText("Scanned")).toBeTruthy();
    expect(screen.getByText("agent offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("says that leaving the page does not stop it, and cannot be closed while it runs", () => {
    show({ items: [{ serverId: "a", state: "running", startedAt: at }, { serverId: "b", state: "pending" }] });
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(screen.getByText(/keeps running/i)).toBeTruthy();
  });
});
