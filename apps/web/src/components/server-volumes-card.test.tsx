import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../i18n/provider";
import { ServerVolumesCard } from "./server-volumes-card";
import { api } from "../lib/api";
import type { HostVolume } from "../lib/types";

const vol = (over: Partial<HostVolume>): HostVolume => ({ name: "v", driver: "local", createdAt: null, kind: "other", usedBy: [], keep: null, ...over });
const VOLUMES = [
  vol({ name: "tugra_appv_a1_data", kind: "app", label: "Shop", resourceId: "a1", keep: "app", usedBy: [{ name: "tugra_a1", running: true }, { name: "old", running: false }] }),
  vol({ name: "pgdata", keep: "alias" }),
  vol({ name: "free" }),
  vol({ name: "f".repeat(64) }),
];

let qc: QueryClient;
const show = (online = true) =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider><ServerVolumesCard id="s1" online={online} /></I18nProvider>
    </QueryClientProvider>,
  );

describe("ServerVolumesCard", () => {
  beforeEach(() => { qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("lists each volume with what uses it, and offers removal only where nothing does", async () => {
    vi.spyOn(api, "getServerVolumes").mockResolvedValue({ canRemove: true, volumes: VOLUMES });
    show();
    const app = await screen.findByTestId("volume-tugra_appv_a1_data");
    expect(within(app).getByRole("link", { name: "Shop" }).getAttribute("href")).toBe("/apps/a1");
    expect(app.textContent).toContain("Used by tugra_a1, old (stopped)");
    expect(within(app).queryByRole("button")).toBeNull();
    const alias = screen.getByTestId("volume-pgdata");
    expect(alias.textContent).toContain("Another volume reads its files through a link");
    expect(within(alias).queryByRole("button")).toBeNull();
    expect(within(screen.getByTestId("volume-free")).getByRole("button", { name: "Remove free" })).toBeTruthy();
    expect(screen.getByText("Unnamed volume")).toBeTruthy();
    expect(screen.getByTestId("volumes-count").textContent).toBe("4 in all, 2 unused");
    fireEvent.click(screen.getByLabelText("Only unused"));
    expect(screen.queryByTestId("volume-pgdata")).toBeNull();
    expect(screen.getByTestId("volume-free")).toBeTruthy();
  });

  it("removes after the exact name is typed", async () => {
    vi.spyOn(api, "getServerVolumes").mockResolvedValue({ canRemove: true, volumes: VOLUMES });
    const rm = vi.spyOn(api, "removeServerVolume").mockResolvedValue({ ok: true });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove free" }));
    const dialog = screen.getByRole("dialog");
    const go = within(dialog).getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "fre" } });
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "free" } });
    fireEvent.click(go);
    await waitFor(() => expect(rm).toHaveBeenCalledWith("s1", "free", "free"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a member who may not remove sees the list without the button", async () => {
    vi.spyOn(api, "getServerVolumes").mockResolvedValue({ canRemove: false, volumes: VOLUMES });
    show();
    expect(within(await screen.findByTestId("volume-free")).queryByRole("button")).toBeNull();
  });

  it("measures sizes only when asked", async () => {
    vi.spyOn(api, "getServerVolumes").mockResolvedValue({ canRemove: true, volumes: VOLUMES });
    const sizes = vi.spyOn(api, "getServerVolumeSizes").mockResolvedValue({ sizes: { free: 5 * 1024 * 1024 } });
    show();
    await screen.findByTestId("volume-free");
    expect(sizes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Measure sizes" }));
    await waitFor(() => expect(screen.getByTestId("volume-free").textContent).toContain("5 MB"));
    expect(screen.getByTestId("volume-pgdata").textContent).toContain("Size unknown");
  });

  it("with the agent offline it says so and asks nothing", () => {
    const get = vi.spyOn(api, "getServerVolumes");
    show(false);
    expect(screen.getByRole("note").textContent).toMatch(/agent is offline/);
    expect(get).not.toHaveBeenCalled();
  });
});
