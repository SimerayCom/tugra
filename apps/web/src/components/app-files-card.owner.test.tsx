import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { AppFilesCard } from "./app-files-card";
import { ChmodDialog } from "./app-file-dialogs";
import { api } from "../lib/api";
import type { AppVolume, FileEntry } from "../lib/types";

afterEach(cleanup);
beforeEach(() => vi.restoreAllMocks());

const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
const VOL: AppVolume[] = [{ name: "data", path: "/data" }];
const e = (name: string, over: Partial<FileEntry>): FileEntry => ({ name, type: "file", size: 1, mode: "-rwxr-xr-x", mtime: 1, ...over });
const show = async (...entries: FileEntry[]) => {
  vi.spyOn(api, "listAppFiles").mockResolvedValue({ entries, truncated: false });
  wrap(<AppFilesCard id="a1" volumes={VOL} />);
  await screen.findByText(entries[0].name);
};

describe("AppFilesCard owner and permissions", () => {
  it("shows mode (s/t letters, octal in the title) and owner:group, numeric or named", async () => {
    await show(
      e("suid", { perm: "4755", uid: 0, gid: 0 }),
      e("shared", { type: "dir", perm: "3770", uid: 1000, gid: 33, uname: "node", gname: "www-data" }),
      e("plain", { perm: "7644", uid: 1000, gid: 1000 }),
      e("link", { type: "symlink", perm: "0777", uid: 5, gid: 6 }),
      e("sock", { type: "other", perm: "0600", uid: 5, gid: 6 }),
    );
    expect(screen.getByText("-rwsr-xr-x").getAttribute("title")).toBe("-rwsr-xr-x (4755)");
    expect(screen.getByText("0:0")).toBeTruthy();
    expect(screen.getByText("drwxrws--T")).toBeTruthy();
    expect(screen.getByText("node:www-data")).toBeTruthy();
    expect(screen.getByText("-rwSr-Sr-T")).toBeTruthy();
    expect(screen.getByText("lrwxrwxrwx")).toBeTruthy();
    expect(screen.getByText("?rw-------")).toBeTruthy();
  });

  it("does not clip a row's menu at the end of the list", async () => {
    await show(e("last", { perm: "0644", uid: 1, gid: 2 }));
    const menu = screen.getByRole("button", { name: "Actions for last" });
    expect((menu.closest(".file-list") as HTMLElement).style.overflow).toBe("");
  });

  it("shows no owner and no octal for an older agent's listing, never root", async () => {
    await show(e("old", {}));
    expect(screen.getByText("-rwxr-xr-x").getAttribute("title")).toBe("-rwxr-xr-x");
    expect(screen.queryByText(/^0:0$|root/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Actions for old" })).toBeNull();
  });

  it("strips control characters from container names and renders them as text", async () => {
    await show(e("f", { perm: "0644", uid: 1, gid: 2, uname: "<b>a\u202eb\n", gname: "g".repeat(65) }));
    expect(screen.getByText("<b>ab:2")).toBeTruthy();
  });

  it("reaches the same data from the row menu (the narrow-screen way), also read-only", async () => {
    await show(e("f", { perm: "2755", uid: 0, gid: 50 }));
    const open = () => fireEvent.click(screen.getByRole("button", { name: "Actions for f" }));
    open();
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Details" }));
    expect(screen.getByText("Mode -rwxr-sr-x (2755), owner 0:50")).toBeTruthy();
    open();
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Hide details" }));
    expect(screen.queryByText(/^Mode /)).toBeNull();
  });

  it("the permissions dialog names the current owner and group", () => {
    wrap(<ChmodDialog name="f" initialMode="0644" owner="node:33" onClose={() => {}} onSubmit={() => {}} />);
    expect(screen.getByText("Current owner and group: node:33")).toBeTruthy();
  });
});
