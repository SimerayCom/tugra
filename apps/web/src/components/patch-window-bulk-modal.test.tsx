import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../i18n/provider";
import { PatchWindowBulkModal } from "./patch-window-bulk-modal";
import { api } from "../lib/api";
import type { ServerView } from "../lib/types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const servers = [
  { id: "s1", name: "alpha", teamId: "t1", canWrite: true, timezone: "Europe/Istanbul", patchWindow: { enabled: true, hour: 4, reboot: false } },
  { id: "s2", name: "beta", teamId: "t1", canWrite: true, bulkProtected: true },
  { id: "s3", name: "gamma", teamId: "t2", canWrite: false },
  { id: "s4", name: "delta", teamId: "t1", canWrite: true },
] as unknown as ServerView[];

const mount = (ids: string[]) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <PatchWindowBulkModal servers={servers} selectedIds={ids} onClose={() => {}} />
      </I18nProvider>
    </QueryClientProvider>,
  );
const row = (name: string) => screen.getByText(name).closest('[data-testid="bulk-window-row"]')!;

describe("PatchWindowBulkModal", () => {
  it("says per server what it has now and why one is left out, and saves one hour for the rest", async () => {
    const spy = vi.spyOn(api, "bulkSetPatchWindow").mockResolvedValue({ applied: ["s1", "s4"], skipped: [], protected: [] });
    mount(["s1", "s2", "s3", "s4"]);
    expect(row("alpha").textContent).toContain("Now at 04:00 (Europe/Istanbul)");
    expect(row("beta").textContent).toContain("Protected");
    expect(row("gamma").textContent).toContain("Read-only");
    expect(row("delta").textContent).toContain("Now off");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save for 2 servers" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(["s1", "s4"], { enabled: true, hour: 2 }));
    expect(await screen.findByText("2 saved · 2 left out")).toBeInTheDocument();
    expect(row("alpha").textContent).toContain("Saved");
    expect(screen.queryByRole("button", { name: /Save for/ })).toBeNull();
  });

  it("turns it off without an hour and says that the restart ends with it", async () => {
    const spy = vi.spyOn(api, "bulkSetPatchWindow").mockResolvedValue({ applied: ["s1"], skipped: [], protected: [] });
    mount(["s1"]);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("combobox")).toBeDisabled();
    expect(screen.getByText(/so does the restart after it/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save for 1 server" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(["s1"], { enabled: false }));
  });

  it("cannot be saved when every chosen server is left out", () => {
    mount(["s2", "s3"]);
    expect(screen.getByRole("button", { name: /Save for 0 servers/ })).toBeDisabled();
  });
});
