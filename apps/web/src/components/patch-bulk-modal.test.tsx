import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../i18n/provider";
import { PatchBulkModal } from "./patch-bulk-modal";
import { ConfirmProvider } from "./confirm";
import { api } from "../lib/api";
import type { ServerView } from "../lib/types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

/** The apply runs as a background job: starting it answers with the job, the window then follows it to its end. */
function mockApplyJob(result: Record<string, unknown>) {
  const job = { id: "j1", kind: "patch-apply", createdAt: new Date().toISOString(), total: 1, done: 0, failed: 0, skipped: [], items: [{ serverId: "s1", state: "pending" }] };
  const done = { ...job, done: 1, finishedAt: new Date().toISOString(), items: [{ serverId: "s1", state: "done", startedAt: job.createdAt, finishedAt: new Date().toISOString(), result }] };
  vi.spyOn(api, "getFleetJob").mockResolvedValue(done as never);
  return vi.spyOn(api, "startUpgradeAllJob").mockResolvedValue(job as never);
}

describe("PatchBulkModal", () => {
  it("reminds that reboots are manual once an apply has finished", async () => {
    mockApplyJob({ serverId: "s1", online: true, exitCode: 0 });
    const servers = [{ id: "s1", name: "box", teamId: "t1", canWrite: true }] as unknown as ServerView[];
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <ConfirmProvider>
            <PatchBulkModal servers={servers} selectedIds={["s1"]} onClose={() => {}} />
          </ConfirmProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply updates" }));
    expect(await screen.findByText(/This never restarts a server/)).toBeInTheDocument();
  });

  const servers = [{ id: "s1", name: "box", teamId: "t1", canWrite: true }] as unknown as ServerView[];
  const mount = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <ConfirmProvider>
            <PatchBulkModal servers={servers} selectedIds={["s1"]} onClose={() => {}} />
          </ConfirmProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );

  it("keeps apps running by default: the fleet apply leaves the container engine out, no confirmation", async () => {
    const spy = mockApplyJob({ serverId: "s1", online: true, exitCode: 0 });
    mount();
    expect(screen.getByRole("checkbox", { name: /Keep apps running/ })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Apply updates" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(["s1"], "except-engine"));
    expect(screen.queryByText(/Docker restarts on 1 server/)).toBeNull();
  });

  it("unticking it warns, and the apply is confirmed before it updates the engine too", async () => {
    const spy = mockApplyJob({ serverId: "s1", online: true, exitCode: 0 });
    mount();
    fireEvent.click(screen.getByRole("checkbox", { name: /Keep apps running/ }));
    expect(screen.getByText(/Docker restarts on every selected server/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Apply updates" }));
    expect(await screen.findByText(/Docker restarts on 1 server, so every app/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText(/Docker restarts on 1 server, so every app/)).toBeNull());
    expect(spy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Apply updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Update and restart apps" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(["s1"], "all"));
  });

  it("never runs the restart-everything update without a confirm provider", () => {
    // useConfirm throws without a provider, so the modal cannot be mounted unguarded: the unconfirmed path does not exist.
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      render(
        <QueryClientProvider client={new QueryClient()}>
          <I18nProvider>
            <PatchBulkModal servers={servers} selectedIds={["s1"]} onClose={() => {}} />
          </I18nProvider>
        </QueryClientProvider>,
      ),
    ).toThrow(/ConfirmProvider/);
    err.mockRestore();
  });

  it("tells that a half-configured engine is refused in keep-apps mode, and shows a failed server's reason", async () => {
    mockApplyJob({ serverId: "s1", online: true, error: "dpkg left docker-ce half-configured" });
    mount();
    expect(screen.getByText(/half-configured is refused in this mode/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Apply updates" }));
    expect(await screen.findByText("dpkg left docker-ce half-configured")).toBeInTheDocument();
  });

  it("follows the apply live: one line per server and the X of N header, and it survives closing the window", async () => {
    mockApplyJob({ serverId: "s1", online: true, exitCode: 0 });
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Apply updates" }));
    expect(await screen.findByText("Finished: 1 of 1")).toBeInTheDocument();
    expect(screen.getByTestId("progress-run").querySelector('[data-state="done"]')).not.toBeNull();
    expect(window.localStorage.getItem("tugra.fleetJob.patch-apply")).toBe("j1");
  });

  it("counts the security updates of each server and of all, and says when a server could not tell", async () => {
    const two = [...servers, { id: "s2", name: "old", teamId: "t1", canWrite: true }] as unknown as ServerView[];
    const job = { id: "j2", kind: "patch-check", createdAt: new Date().toISOString(), total: 2, done: 0, failed: 0, skipped: [], items: [{ serverId: "s1", state: "pending" }, { serverId: "s2", state: "pending" }] };
    const item = (serverId: string, updates: object) => ({ serverId, state: "done", startedAt: job.createdAt, finishedAt: job.createdAt, result: { serverId, online: true, updates } });
    vi.spyOn(api, "startCheckUpdatesJob").mockResolvedValue(job as never);
    vi.spyOn(api, "getFleetJob").mockResolvedValue({ ...job, done: 2, finishedAt: job.createdAt, items: [item("s1", { count: 5, securityCount: 2 }), item("s2", { count: 3, securityCount: null })] } as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <ConfirmProvider>
            <PatchBulkModal servers={two} selectedIds={["s1", "s2"]} onClose={() => {}} />
          </ConfirmProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Check updates" }));
    expect(await screen.findByText(/2 for security/)).toBeInTheDocument();
    const summary = screen.getByTestId("patch-check-summary");
    expect(summary).toHaveTextContent("Security updates among them: 2.");
    expect(summary).toHaveTextContent("1 server could not tell");
  });

  it("never shows a raw gateway error when the job cannot be started", async () => {
    const { ApiError } = await import("../lib/api");
    vi.spyOn(api, "startUpgradeAllJob").mockRejectedValue(new ApiError(524, "HTTP 524"));
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Apply updates" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not reach the hub");
    expect(screen.queryByText(/524/)).toBeNull();
  });

  it("after a keep-apps apply, says the engine was left out on purpose and how to install it", async () => {
    mockApplyJob({ serverId: "s1", online: true, exitCode: 0 });
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Apply updates" }));
    expect(await screen.findByTestId("patch-engine-left")).toHaveTextContent("left out on purpose");
  });
});
