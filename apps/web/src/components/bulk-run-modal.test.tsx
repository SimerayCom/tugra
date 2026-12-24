import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import type { ServerView } from "../lib/types";
import { BulkRunModal } from "./bulk-run-modal";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const servers = [{ id: "s1", name: "edge-a", canWrite: true }] as unknown as ServerView[];
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <BulkRunModal servers={servers} selectedIds={["s1"]} onClose={() => undefined} />
      </I18nProvider>
    </QueryClientProvider>,
  );
const finished = { id: "op1", command: "uptime", tasks: [{ id: "t", serverId: "s1", status: "DONE" as const, exitCode: 0, output: "up", finishedAt: new Date().toISOString() }] };

describe("BulkRunModal after the window was closed", () => {
  it("goes back to the run it was following", async () => {
    window.localStorage.setItem("tugra.fleetJob.bulk-command", JSON.stringify({ id: "op1", startedAt: new Date().toISOString() }));
    const get = vi.spyOn(api, "getBulk").mockResolvedValue(finished as never);
    open();
    expect(await screen.findByText("edge-a")).toBeTruthy();
    expect(get).toHaveBeenCalledWith("op1");
    fireEvent.click(screen.getByRole("button", { name: "Start a new run" }));
    expect(screen.getByPlaceholderText("e.g. uptime")).toBeTruthy();
    expect(window.localStorage.getItem("tugra.fleetJob.bulk-command")).toBeNull();
  });

  it("a run that never ends does not keep a new command from being started", async () => {
    window.localStorage.setItem("tugra.fleetJob.bulk-command", JSON.stringify({ id: "op1", startedAt: new Date().toISOString() }));
    vi.spyOn(api, "getBulk").mockResolvedValue({ id: "op1", command: "df -h", tasks: [{ id: "t1", serverId: "s1", status: "RUNNING", exitCode: null, output: "" }] } as never);
    open();
    expect(await screen.findByText("df -h")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start a new run" }));
    expect(screen.getByPlaceholderText("e.g. uptime")).toBeTruthy();
  });

  it("forgets a run that is gone or belongs to someone else", async () => {
    window.localStorage.setItem("tugra.fleetJob.bulk-command", JSON.stringify({ id: "op1", startedAt: new Date().toISOString() }));
    vi.spyOn(api, "getBulk").mockRejectedValue(new ApiError(403, "not your operation"));
    open();
    await waitFor(() => expect(screen.getByPlaceholderText("e.g. uptime")).toBeTruthy());
    expect(window.localStorage.getItem("tugra.fleetJob.bulk-command")).toBeNull();
  });
});
