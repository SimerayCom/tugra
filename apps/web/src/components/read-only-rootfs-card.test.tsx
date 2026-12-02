import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { ReadOnlyRootfsCard } from "./read-only-rootfs-card";
import { api } from "../lib/api";

afterEach(cleanup);

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.restoreAllMocks();
});

const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );

describe("ReadOnlyRootfsCard", () => {
  it("turns it on with a suggested framework path and saves exactly that", async () => {
    const save = vi.spyOn(api, "setAppReadOnlyRootfs").mockResolvedValue({ ok: true });
    wrap(<ReadOnlyRootfsCard id="a1" readOnlyRootfs={false} writablePaths={[]} />);
    expect(screen.queryByLabelText("Writable paths")).toBeNull(); // the paths only show once it is on
    fireEvent.click(screen.getByLabelText("Make the root file system read-only"));
    fireEvent.click(screen.getByRole("button", { name: "Next.js cache" }));
    expect((screen.getByLabelText("Writable paths") as HTMLInputElement).value).toBe("/app/.next/cache");
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(save).toHaveBeenCalledWith("a1", true, ["/app/.next/cache"]));
  });

  it("refuses a relative path or one with .. before anything is sent", () => {
    const save = vi.spyOn(api, "setAppReadOnlyRootfs");
    wrap(<ReadOnlyRootfsCard id="a1" readOnlyRootfs writablePaths={[]} />);
    fireEvent.change(screen.getByLabelText("Writable paths"), { target: { value: "/ok\n/a/../etc" } });
    expect(screen.getByText(/"\/a\/\.\.\/etc" is not an absolute path/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /save/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it("says why it does not apply to a compose app and offers no switch", () => {
    wrap(<ReadOnlyRootfsCard id="a1" readOnlyRootfs={false} writablePaths={[]} disabledReason="Set read_only in the compose file for a compose app." />);
    expect(screen.getByText("Set read_only in the compose file for a compose app.")).toBeTruthy();
    expect(screen.queryByLabelText("Make the root file system read-only")).toBeNull();
  });
});
