import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { ConfirmProvider } from "../../../../components/confirm";
import { TeamScopeProvider } from "../../../../components/team-scope";
import { api } from "../../../../lib/api";
import { downloadTextFile } from "../../../../lib/recovery-codes-file";
import ProjectPage from "./page";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams(), useParams: () => ({ id: "p1" }), usePathname: () => "/projects/p1" }));
vi.mock("../../../../lib/recovery-codes-file", async (original) => ({ ...(await original<object>()), downloadTextFile: vi.fn() }));
vi.setConfig({ testTimeout: 30_000 });

const project = (envVars: number, own: number) =>
  ({ id: "p1", teamId: "t1", name: "shop", isDefault: false, role: "OWNER", canWrite: true, iconUpdatedAt: null, color: null, createdAt: "2026-01-01T00:00:00Z", variableCount: own,
    environments: [{ id: "e1", name: "staging", isDefault: true, appCount: 0, dbCount: 0, resources: [], variableCount: envVars, createdAt: "2026-01-01T00:00:00Z" }] }) as never;

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Acme", role: "OWNER" }] as never);
  vi.spyOn(api, "deleteEnvironment").mockResolvedValue(undefined as never);
  vi.spyOn(api, "deleteProject").mockResolvedValue(undefined as never);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><TeamScopeProvider><ConfirmProvider><ProjectPage /></ConfirmProvider></TeamScopeProvider></I18nProvider>
    </QueryClientProvider>,
  );

describe("exporting the settings", () => {
  const filled = (canExport: boolean) => ({ ...(project(0, 0) as object), canWrite: !canExport, canExport, role: "MEMBER", environments: [{ id: "e1", name: "production", isDefault: true, appCount: 1, dbCount: 0, resources: [], variableCount: 0, createdAt: "2026-01-01T00:00:00Z" }] }) as never;

  it("saves the file the hub made", async () => {
    vi.spyOn(api, "getProject").mockResolvedValue(filled(true));
    vi.spyOn(api, "exportProject").mockResolvedValue({ fileName: "tugra.yaml", yaml: "version: 1\n" });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Export settings" }));
    await waitFor(() => expect(downloadTextFile).toHaveBeenCalledWith("tugra.yaml", "version: 1\n"));
    expect(api.exportProject).toHaveBeenCalledWith("p1");
  });

  it("is not offered to who may not configure apps and databases, nor for a project with nothing in it", async () => {
    vi.spyOn(api, "getProject").mockResolvedValue(filled(false));
    show();
    await screen.findByRole("button", { name: "Rename" });
    expect(screen.queryByRole("button", { name: "Export settings" })).toBeNull();
    cleanup();
    vi.spyOn(api, "getProject").mockResolvedValue({ ...(project(0, 0) as object), canExport: true } as never);
    show();
    await screen.findByRole("button", { name: "Delete project" });
    expect(screen.queryByRole("button", { name: "Export settings" })).toBeNull();
  });
});

describe("deleting an empty project or environment", () => {
  it("asks before it deletes an environment, and deletes nothing when cancelled", async () => {
    vi.spyOn(api, "getProject").mockResolvedValue(project(0, 0));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Delete environment" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Delete the empty environment staging?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.deleteEnvironment).not.toHaveBeenCalled();
  });

  it("names the shared variables that go with an environment, also ones added after the page loaded, and wants its name typed", async () => {
    vi.spyOn(api, "getProject").mockResolvedValueOnce(project(0, 0)).mockResolvedValue(project(4, 0));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Delete environment" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("shared variables (4)");
    const ok = within(dialog).getByRole("button", { name: "Confirm" }) as HTMLButtonElement;
    expect(ok.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "staging" } });
    fireEvent.click(ok);
    await waitFor(() => expect(api.deleteEnvironment).toHaveBeenCalledWith("e1"));
  });

  it("neither asks nor deletes when the variables cannot be counted", async () => {
    const get = vi.spyOn(api, "getProject").mockResolvedValueOnce(project(0, 0)).mockRejectedValue(new Error("offline"));
    show();
    const btn = (await screen.findByRole("button", { name: "Delete environment" })) as HTMLButtonElement;
    fireEvent.click(btn);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(btn.disabled).toBe(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.deleteEnvironment).not.toHaveBeenCalled();
  });

  it("counts the project's own variables and those of its environments when the project is deleted", async () => {
    vi.spyOn(api, "getProject").mockResolvedValue(project(2, 3));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Delete project" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("shared variables (5,");
    expect(api.deleteProject).not.toHaveBeenCalled();
  });
});
