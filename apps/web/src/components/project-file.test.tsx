import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { I18nProvider } from "../i18n/provider";
import { ConfirmProvider } from "./confirm";
import { ProjectFile } from "./project-file";
import { api, ApiError } from "../lib/api";
import messages from "../i18n/locales/en/projectFile.json";
import { needsByKind, split, type ProjectFileItem, type ProjectFilePlan } from "../lib/project-file";

const item = (over: Partial<ProjectFileItem> = {}): ProjectFileItem => ({ kind: "app", ref: "app:a1", environment: "production", name: "web", action: "change", changes: [{ path: "limits.memoryMb", from: null, to: "512" }], notes: [], kept: [], needs: [], ...over });
const plan = (over: Partial<ProjectFilePlan> = {}): ProjectFilePlan => ({
  fingerprint: "f".repeat(64), changes: true, fileProject: "shop", items: [item(), item({ ref: "app:a2", name: "worker", action: "none", changes: [] })],
  onlyHere: [{ ref: "database:d1", kind: "database", environment: "production", name: "old", app: null }], ...over,
});

afterEach(cleanup);
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, "listServers").mockResolvedValue([{ id: "s1", name: "fra-1", teamId: "t1" }, { id: "s2", name: "other", teamId: "t2" }] as never);
});
const show = () =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><ConfirmProvider><ProjectFile projectId="p1" teamId="t1" /></ConfirmProvider></I18nProvider></QueryClientProvider>);
const compare = async (text = "version: 1") => {
  const file = new File([text], "tugra.yaml");
  Object.defineProperty(file, "text", { value: async () => text });
  fireEvent.change(await screen.findByLabelText(/^Settings file/), { target: { files: [file] } });
  const button = screen.getByRole("button", { name: "Show the differences" });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
};

describe("applying a settings file", () => {
  it("shows the differences first and applies exactly what was shown", async () => {
    vi.spyOn(api, "planProjectFile").mockResolvedValue(plan());
    const apply = vi.spyOn(api, "applyProjectFile").mockResolvedValue({ complete: true, deleted: [], items: [{ kind: "app", environment: "production", name: "web", id: "a1", status: "changed", written: ["limits.memoryMb"], problems: [], warnings: [] }] });
    show();
    await compare();
    expect(await screen.findByText("limits.memoryMb")).toBeTruthy();
    expect(screen.getByText("1 more has the settings of the file already.")).toBeTruthy();
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("The file is applied")).toBeTruthy();
    expect(apply).toHaveBeenCalledWith({ projectId: "p1", file: "version: 1", fingerprint: "f".repeat(64), delete: [] }, expect.any(String));
    expect(screen.getByRole("link", { name: "web" }).getAttribute("href")).toBe("/apps/a1");
  });

  it("deletes only what was ticked, and asks once more", async () => {
    vi.spyOn(api, "planProjectFile").mockResolvedValue(plan({ changes: false, items: [] }));
    const apply = vi.spyOn(api, "applyProjectFile").mockResolvedValue({ complete: true, items: [], deleted: [{ ref: "database:d1", kind: "database", name: "old", status: "deleted" }] });
    show();
    await compare();
    const box = await screen.findByRole("checkbox", { name: /Delete the database old/ });
    expect(screen.queryByRole("button", { name: /^Apply/ })).toBeNull(); // nothing to write and nothing ticked
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Apply and delete 1 item" }));
    expect(await screen.findByText(/This deletes: Database old \(production\)/)).toBeTruthy();
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "Apply and delete 1 item" }).at(-1)!);
    await waitFor(() => expect(apply).toHaveBeenCalledWith(expect.objectContaining({ delete: ["database:d1"] }), expect.any(String)));
  });

  it("offers to compare again when the project changed meanwhile", async () => {
    const asked = vi.spyOn(api, "planProjectFile").mockResolvedValue(plan());
    vi.spyOn(api, "applyProjectFile").mockRejectedValue(new ApiError(409, "changed", "changed_since_plan"));
    show();
    await compare();
    fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
    fireEvent.click(await screen.findByRole("button", { name: "Compare again" }));
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "Apply" })).toBeTruthy(); // also when nothing differs from the first time
  });

  it("another server keeps what was ticked", async () => {
    const blocked = item({ ref: null, action: "blocked", changes: [], notes: [{ code: "server_unknown", path: "server" }] });
    const asked = vi.spyOn(api, "planProjectFile").mockResolvedValueOnce(plan({ items: [blocked] })).mockResolvedValueOnce(plan({ fingerprint: "e".repeat(64) }));
    show();
    await compare();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Delete the database old/ }));
    await waitFor(() => expect(screen.queryByText("fra-1")).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/^Server for new apps/), { target: { value: "s1" } });
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "Apply and delete 1 item" })).toBeTruthy();
  });

  it("says why something was not created, and what is still to enter", async () => {
    vi.spyOn(api, "planProjectFile").mockResolvedValue(plan({ items: [
      item({ ref: null, action: "create", needs: [{ kind: "variable", name: "API_KEY" }] }),
      item({ ref: null, name: "worker", action: "blocked", changes: [], notes: [{ code: "hidden", path: "source.image" }] }),
    ] }));
    const row = { kind: "app" as const, environment: "production", id: null, written: [], problems: [], warnings: [] };
    vi.spyOn(api, "applyProjectFile").mockResolvedValue({ complete: false, deleted: [], items: [{ ...row, name: "web", id: "a9", status: "created" }, { ...row, name: "worker", status: "blocked" }] });
    show();
    await compare();
    fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
    expect(await screen.findByText("Not everything was applied")).toBeTruthy();
    expect(screen.getByText("API_KEY")).toBeTruthy();
    expect(screen.getByText("source.image")).toBeTruthy();
  });

  it("asks for a server of the team when the file names another", async () => {
    const asked = vi.spyOn(api, "planProjectFile").mockResolvedValue(plan({ changes: false, onlyHere: [], items: [item({ ref: null, action: "blocked", changes: [], notes: [{ code: "server_unknown", path: "server" }] })] }));
    show();
    await compare();
    const select = await screen.findByLabelText(/^Server for new apps/);
    await waitFor(() => expect(screen.queryByText("fra-1")).toBeTruthy());
    expect(screen.queryByText("other")).toBeNull();
    fireEvent.change(select, { target: { value: "s1" } });
    await waitFor(() => expect(asked).toHaveBeenLastCalledWith({ projectId: "p1", file: "version: 1", serverId: "s1" }));
  });
});

describe("the texts", () => {
  const source = (p: string) => readFileSync(path.join(__dirname, "../../../hub-api/src/blueprint", p), "utf8");
  const listed = (text: string, name: string) => [...new RegExp(`${name} = \\[([\\s\\S]*?)\\] as const`).exec(text)![1].matchAll(/"([a-z_A-Z]+)"/g)].map((m) => m[1]);

  it("every code of the hub has a sentence", () => {
    expect(listed(source("plan/settle.ts"), "NOTE_CODES").filter((c) => !(c in messages.note))).toEqual([]);
    expect(listed(source("plan/plan.ts"), "NEED_KINDS").filter((c) => !(c in messages.need))).toEqual([]);
    expect(listed(source("plan/read.ts"), "FILE_ERRORS").filter((c) => !(c in messages.error))).toEqual([]);
  });
});

describe("what the screen makes of an answer", () => {
  it("leaves out what has nothing to say and counts it", () => {
    const { shown, same } = split(plan({ items: [item({ kind: "project", action: "none", changes: [] }), item(), item({ name: "x", action: "none", changes: [], needs: [{ kind: "variable", name: "A" }] }), item({ name: "y", action: "none", changes: [] })] }));
    expect([shown.map((i) => i.name), same]).toEqual([["web", "x"], 1]);
  });
  it("groups the values to enter", () => {
    expect(needsByKind([{ kind: "variable", name: "A" }, { kind: "secret", name: "gitToken" }, { kind: "variable", name: "B" }])).toEqual([["variable", ["A", "B"]], ["secret", ["gitToken"]]]);
  });
});
