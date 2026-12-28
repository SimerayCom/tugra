import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { I18nProvider } from "../i18n/provider";
import { PlatformFileImport } from "./platform-file-import";
import { api, ApiError } from "../lib/api";
import messages from "../i18n/locales/en/platformFile.json";
import { byReason, chosenRefs, DOKKU_COMMAND, DOKKU_VALUES_COMMAND, firstChoice, type PlatformFileApp, type PlatformFilePreview } from "../lib/platform-file";

const app = (over: Partial<PlatformFileApp> = {}): PlatformFileApp => ({
  ref: "service:shop", name: "shop", role: "web", image: null, repository: "https://github.com/acme/shop", branch: "main", buildType: "NIXPACKS", port: 3000,
  variables: ["TOKEN"], generated: ["SECRET"], missing: [{ key: "STRIPE_KEY", reason: "no_value" }], databases: [{ key: "DATABASE_URL", ref: "db:main" }],
  volumes: [], tasks: [], domains: [], exists: false, needsRepository: false, usable: true, ...over,
});
const preview = (over: Partial<PlatformFilePreview> = {}): PlatformFilePreview => ({
  format: "render",
  apps: [app(), app({ ref: "service:old", name: "old", exists: true, databases: [], missing: [] })],
  databases: [{ ref: "db:main", name: "main", engine: "POSTGRES", version: "16", exists: false }],
  notes: [{ field: "services[0].headers", code: "not_carried", level: "warn" }, { field: "services[0].plan", code: "platform_only", level: "info" }],
  ...over,
});

afterEach(cleanup);
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, "listServers").mockResolvedValue([{ id: "s1", name: "web-1", teamId: "t1" }] as never);
  vi.spyOn(api, "listProjects").mockResolvedValue([{ id: "p1", name: "Shop", teamId: "t1", environments: [{ id: "e1", name: "production", isDefault: true }] }] as never);
  vi.spyOn(api, "listGitSources").mockResolvedValue([]);
});
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><PlatformFileImport /></I18nProvider></QueryClientProvider>);
const check = async () => {
  fireEvent.change(await screen.findByLabelText(/^Variables/), { target: { value: "A=1" } });
  const button = screen.getByRole("button", { name: "Check the files" });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
};

describe("the file import", () => {
  it("sends the chosen files and the pasted variables, shows what they make, and creates only what is chosen", async () => {
    const asked = vi.spyOn(api, "previewPlatformFile").mockResolvedValue(preview());
    const made = vi.spyOn(api, "applyPlatformFile").mockResolvedValue({
      databases: [{ ref: "db:main", name: "main", status: "failed", error: "the port is taken" }],
      apps: [{ ref: "service:shop", name: "shop", status: "created", id: "a1", missing: [{ key: "STRIPE_KEY", reason: "no_value" }], problems: [{ field: "volumes", error: "not allowed" }] }],
    });
    show();
    const file = new File(["services: []"], "render.yaml");
    Object.defineProperty(file, "text", { value: async () => "services: []" });
    fireEvent.change(await screen.findByLabelText(/^Project files/), { target: { files: [file] } });
    await check();

    const create = await screen.findByRole("button", { name: "Create 2 items" });
    expect(asked).toHaveBeenCalledWith({ serverId: "s1", environmentId: "e1", files: [{ name: "render.yaml", text: "services: []" }, { name: ".env", text: "A=1" }] });
    expect(screen.getByText("Already here")).toBeTruthy();
    expect(screen.getByText(/the file gives no value/)).toBeTruthy();
    expect(screen.getByText(/no such setting here/)).toBeTruthy();
    fireEvent.click(create);
    expect((await screen.findByRole("link", { name: "shop" })).getAttribute("href")).toBe("/apps/a1");
    expect(made).toHaveBeenCalledWith(expect.objectContaining({ apps: ["service:shop"], databases: ["db:main"] }), expect.any(String));
    expect(screen.getByText("the port is taken")).toBeTruthy();
    expect(screen.getByText(/not allowed/)).toBeTruthy();
  });

  it("says which apps need a repository and creates nothing until then; going back keeps the form", async () => {
    vi.spyOn(api, "previewPlatformFile").mockResolvedValue(preview({ apps: [app({ needsRepository: true, repository: null })] }));
    show();
    await check();
    expect((await screen.findByRole("alert")).textContent).toContain("shop");
    expect((screen.getByRole("button", { name: /^Create/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Change the files" }));
    expect((screen.getByLabelText(/^Variables/) as HTMLTextAreaElement).value).toBe("A=1");
  });

  it("takes a repository for each app and sends the ones of the chosen apps", async () => {
    vi.spyOn(api, "previewPlatformFile").mockResolvedValue(preview({ databases: [], apps: ["shop", "blog"].map((name) => app({ ref: `dokku:${name}`, name, needsRepository: true, repository: null, databases: [] })) }));
    const made = vi.spyOn(api, "applyPlatformFile").mockResolvedValue({ databases: [], apps: [] });
    show();
    await check();
    fireEvent.change(await screen.findByLabelText("Repository of shop"), { target: { value: " https://github.com/acme/shop " } });
    fireEvent.change(screen.getByLabelText("Branch of shop"), { target: { value: "main" } });
    expect(screen.getByRole("alert").textContent).toContain("blog");
    expect(screen.getByRole("alert").textContent).not.toContain("shop");
    fireEvent.change(screen.getByLabelText("Repository of blog"), { target: { value: "https://github.com/acme/blog" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "blog" })); // typed, then left out
    expect(screen.queryByLabelText("Repository of blog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create 1 item" }));
    await waitFor(() => expect(made).toHaveBeenCalled());
    expect(made.mock.calls[0][0]).toMatchObject({ apps: ["dokku:shop"], repositories: { "dokku:shop": { url: "https://github.com/acme/shop", branch: "main" } } });
    expect(made.mock.calls[0][0].repositories).not.toHaveProperty("dokku:blog");
  });

  it("names the file and the line that cannot be read", async () => {
    vi.spyOn(api, "previewPlatformFile").mockRejectedValue(new ApiError(400, "file_broken", "file_broken", { file: "fly.toml", line: 7 }));
    show();
    await check();
    expect((await screen.findByRole("alert")).textContent).toBe("fly.toml cannot be read. Check line 7.");
  });
});

describe("the choice", () => {
  it("starts with everything new, and sends a database that exists only with an app that uses it", () => {
    const p = preview({ databases: [{ ref: "db:main", name: "main", engine: "POSTGRES", version: null, exists: true }, { ref: "db:x", name: "x", engine: "REDIS", version: null, exists: true }] });
    expect([...firstChoice(p)]).toEqual(["service:shop"]);
    expect(chosenRefs(p, firstChoice(p))).toEqual({ apps: ["service:shop"], databases: ["db:main"] });
    expect(byReason([{ key: "A", reason: "x" }, { key: "B", reason: "y" }, { key: "C", reason: "x" }])).toEqual([["x", ["A", "C"]], ["y", ["B"]]]);
  });
});

describe("the command for a Dokku server", () => {
  it("is the one in the docs and asks every question the hub reads", () => {
    const docs = readFileSync(path.resolve(__dirname, "../../../../docs/import-from-a-file.md"), "utf8");
    expect(docs).toContain(`\n${DOKKU_COMMAND}\n`);
    expect(docs).toContain(`\n${DOKKU_VALUES_COMMAND}\n`);
    const hub = readFileSync(path.resolve(__dirname, "../../../hub-api/src/importer/sources/platform-file/dokku.ts"), "utf8");
    const read = [.../DOKKU_QUESTIONS = \[([^\]]*)\]/.exec(hub)![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const asked = /for q in ([^;]+);/.exec(DOKKU_COMMAND)![1].split(" ");
    expect(asked).toEqual(read);
  });

  it("never asks for the value of a variable", () => {
    expect(DOKKU_COMMAND).not.toMatch(/config:(?:export|show|get|bundle)|config /);
  });
});

describe("texts", () => {
  it("there is one for every code the hub can send", () => {
    const hub = readFileSync(path.resolve(__dirname, "../../../hub-api/src/importer/sources/platform-file/model.ts"), "utf8");
    const levels = /NOTE_LEVELS = \{([\s\S]*?)\n\}/.exec(hub)![1];
    expect(Object.keys(messages.note).sort()).toEqual([...levels.matchAll(/^\s+(\w+): "(?:warn|info)"/gm)].map((m) => m[1]).sort());
    const reasons = /MISSING_REASONS = \[([^\]]*)\]/.exec(hub)![1];
    expect(Object.keys(messages.missing).sort()).toEqual([...reasons.matchAll(/"(\w+)"/g)].map((m) => m[1]).sort());
  });
});
