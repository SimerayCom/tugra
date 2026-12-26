import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import apps from "../i18n/locales/en/apps.json";
import { api, ApiError } from "../lib/api";
import * as files from "../lib/recovery-codes-file";
import type { LogSearch } from "../lib/types";
import { LogHistoryCard } from "./log-history-card";

let mobile = false;
vi.mock("../hooks/useIsMobile", () => ({ useIsMobile: () => mobile }));

const live = { id: "dep-live-0000001", status: "SUCCESS" as const, kind: "DEPLOY", commitSha: "b52d0f3aaaa", commitMessage: "Faster start", at: new Date(Date.now() - 3 * 3600_000).toISOString() };
const bad = { id: "dep-bad-00000002", status: "FAILED" as const, kind: "DEPLOY", commitSha: "a41c9e2bbbb", commitMessage: "Rate-limit per API key", at: new Date(Date.now() - 2 * 3600_000).toISOString() };
const answer = (over: Partial<LogSearch> = {}): LogSearch => ({
  output: "2026-12-02T18:21:00.5Z stderr ERROR login failed for ••••\n",
  stored: true, more: false, offline: false, containers: ["_"], keptFrom: null,
  sections: [{ deploymentId: live.id, build: [], run: 1 }, { deploymentId: bad.id, build: [{ line: 12, text: "npm ERROR missing script" }], run: 0 }],
  deployments: [bad, live],
  ...over,
});
const EMPTY = answer({ output: "", sections: [], deployments: [] });

let qc: QueryClient;
beforeEach(() => {
  mobile = false;
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.restoreAllMocks();
  vi.spyOn(api, "getDeployments").mockResolvedValue([{ ...bad, createdAt: bad.at }, { ...live, createdAt: live.at }] as never);
});
afterEach(cleanup);
const show = (props: Partial<React.ComponentProps<typeof LogHistoryCard>> = {}) =>
  render(<QueryClientProvider client={qc}><I18nProvider><LogHistoryCard id="a1" appName="shop" {...props} /></I18nProvider></QueryClientProvider>);
const search = (text: string) => {
  fireEvent.change(screen.getByLabelText("Contains"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
};

describe("LogHistoryCard", () => {
  it("shows the newest lines first, then every match under the deployment it belongs to", async () => {
    const get = vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer());
    show();
    await waitFor(() => expect(screen.getByText("The last 24 hours, newest at the bottom (2 lines)")).toBeTruthy());
    expect(get.mock.calls[0][1]).toMatchObject({ limit: 100, source: "run,build", mask: 1 });
    expect(screen.queryByRole("button", { name: "Show 20 lines around" })).toBeNull(); // no text, so the neighbours are there already

    search(" ERROR ");
    await waitFor(() => expect(screen.getByText("Lines found: 2, newest at the bottom")).toBeTruthy());
    const [id, q] = get.mock.calls[1];
    expect(id).toBe("a1");
    expect(q).toMatchObject({ q: "ERROR", limit: 1000, mask: 1 });
    expect(q.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/); // second precision, what the hub accepts

    const failed = screen.getByRole("region", { name: /Deployment a41c9e2 · Rate-limit per API key · .* · Failed/ });
    expect(within(failed).getByText(/missing script/)).toBeTruthy();
    expect(within(failed).queryByText(/login failed/)).toBeNull();
    const link = within(failed).getByRole("link");
    expect(link.getAttribute("href")).toBe(`/apps/a1/deployments/${bad.id}`);
    expect(link.textContent).toMatch(/2h ago.*Failed/);
    const served = screen.getByRole("region", { name: /Deployment b52d0f3 .* Succeeded/ });
    expect(within(served).getByText(/login failed/)).toBeTruthy();
    expect(within(served).getByText("ERROR").tagName).toBe("MARK");
    expect(served.querySelector('[data-level="error"]')).toBeTruthy();
    // readable on the dark surface in the light theme too
    expect(screen.getByRole("region", { name: "Log lines" }).style.getPropertyValue("--c-g")).toBe("#34c759");
  });

  it("a deployment that still works turns, a finished one keeps its mark", async () => {
    vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer({ deployments: [{ ...bad, status: "RUNNING" }, live] }));
    show();
    const running = await screen.findByRole("region", { name: /Deployment a41c9e2/ });
    expect(within(running).getByTestId("activity-spinner")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: /Deployment b52d0f3/ })).queryByTestId("activity-spinner")).toBeNull();
  });

  it("opens the lines around a match, of the app and of a build", async () => {
    vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer());
    const around = vi.spyOn(api, "getAppLogContext").mockResolvedValue({ lines: ["before it", "the line", "after it"], match: 1 });
    show();
    search("ERROR");
    const buttons = await waitFor(() => {
      const b = screen.getAllByRole("button", { name: "Show 20 lines around" });
      expect(b).toHaveLength(2);
      return b;
    });
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(screen.getByText("the line").getAttribute("data-match")).toBe("true"));
    expect(screen.getByText("before it").getAttribute("data-match")).toBeNull();
    expect(around).toHaveBeenLastCalledWith("a1", { at: "2026-12-02T18:21:00.5Z", container: undefined, mask: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Hide the lines around" }));
    expect(screen.queryByTestId("log-around")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Show 20 lines around" })[1]);
    await waitFor(() => expect(around).toHaveBeenLastCalledWith("a1", { deployment: bad.id, line: 12, mask: 1 }));
  });

  it("downloads exactly the lines on the screen, with their values hidden", async () => {
    vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer());
    const save = vi.spyOn(files, "downloadTextFile").mockImplementation(() => undefined);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Download results" }));
    const [name, text] = save.mock.calls[0];
    expect(name).toMatch(/^shop-logs-\d{8}-\d{6}\.txt$/);
    expect(text.split("\n").filter((l) => l && !l.startsWith("==="))).toEqual(["2026-12-02T18:21:00.5Z stderr ERROR login failed for ••••", "npm ERROR missing script"]);
    expect(text).toContain("Deployment a41c9e2 · Rate-limit per API key");
  });

  it("says when results are cut, and when older lines are gone", async () => {
    const get = vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer({ more: true, keptFrom: { at: "2026-12-01T00:00:00.000Z", removed: true } }));
    show();
    await waitFor(() => expect(screen.getByText("Showing the newest 2 lines.")).toBeTruthy());
    expect(screen.getByText(/^Older lines were removed\./)).toBeTruthy();
    get.mockResolvedValue(answer({ keptFrom: { at: "2026-12-01T00:00:00.000Z", removed: false } }));
    search("x");
    await waitFor(() => expect(screen.getByText(/^Nothing from before .* is kept\. The server keeps 7 days and up to 200 MB per app\.$/)).toBeTruthy());
    expect(screen.getByText("Logs are kept for 7 days, up to 200 MB per app, on the server.")).toBeTruthy();
  });

  it("offers the whole week when nothing matches, and says when nothing is stored", async () => {
    const get = vi.spyOn(api, "searchAppLogs").mockResolvedValue(EMPTY);
    show();
    search("nope");
    await waitFor(() => expect(screen.getByText("No line in this window matches.")).toBeTruthy());
    get.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Search the last 7 days" }));
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(get.mock.calls[0][1].q).toBe("nope");
    expect(Date.now() - Date.parse(get.mock.calls[0][1].since!)).toBeGreaterThan(6.9 * 86400_000);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Search the last 7 days" })).toBeNull());
    // no running lines are kept, and the build logs do not have the text either: both are said
    get.mockResolvedValue({ ...EMPTY, stored: false, more: true });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(screen.getByText(/^No running lines are stored for this app yet\./)).toBeTruthy());
    expect(screen.getByText("No line in this window matches.")).toBeTruthy();
    expect(screen.getByText("Not everything here was searched. Choose a shorter window or one deployment.")).toBeTruthy();
  });

  it("an app without stored lines and without a search shows that alone", async () => {
    vi.spyOn(api, "searchAppLogs").mockResolvedValue({ ...EMPTY, stored: false });
    show();
    await waitFor(() => expect(screen.getByText(/^No running lines are stored for this app yet\./)).toBeTruthy());
    expect(screen.queryByText("No line in this window matches.")).toBeNull();
  });

  it("says that the server is offline, next to the build lines or alone", async () => {
    const get = vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer({ offline: true, output: "", sections: [{ deploymentId: bad.id, build: [{ line: 1, text: "from the build" }], run: 0 }] }));
    show();
    await waitFor(() => expect(screen.getByText("Logs live on the server, which is offline.")).toBeTruthy());
    expect(screen.getByText("from the build")).toBeTruthy();
    get.mockRejectedValue(new ApiError(503, "x", "agent_offline"));
    search("a");
    await waitFor(() => expect(screen.queryByText("from the build")).toBeNull());
    expect(screen.getByText("Logs live on the server, which is offline.")).toBeTruthy();
    get.mockRejectedValue(new ApiError(400, "the server could not read the stored logs"));
    search("b");
    await waitFor(() => expect(screen.getByText("The logs could not be read. the server could not read the stored logs")).toBeTruthy());
  });

  it("an offline server or a failed read can be asked again with the same search", async () => {
    const get = vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer());
    show();
    await screen.findByRole("button", { name: "Download results" });
    get.mockRejectedValue(new ApiError(503, "x", "agent_offline"));
    search("ERROR");
    await waitFor(() => expect(screen.getByText("Logs live on the server, which is offline.")).toBeTruthy());
    get.mockRejectedValue(new ApiError(500, "no answer"));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("The logs could not be read. no answer")).toBeTruthy());
    get.mockResolvedValue(answer());
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("Lines found: 2, newest at the bottom")).toBeTruthy());
    expect(get.mock.calls.at(-1)![1]).toMatchObject({ q: "ERROR" });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("an app that was never deployed is not told to update its agent", async () => {
    vi.spyOn(api, "searchAppLogs").mockResolvedValue({ ...EMPTY, stored: false });
    vi.spyOn(api, "getDeployments").mockResolvedValue([]);
    show();
    await waitFor(() => expect(screen.getByText(/^No deployment and no running lines are on record/)).toBeTruthy());
    expect(screen.queryByText(/agent is updated/)).toBeNull();
  });

  it("a deployment list that could not be loaded is said next to the filter, and the search still works", async () => {
    vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer());
    const list = vi.spyOn(api, "getDeployments").mockRejectedValue(new ApiError(500, "x"));
    show();
    await waitFor(() => expect(screen.getByText("The list of deployments could not be loaded.")).toBeTruthy());
    expect(await screen.findByRole("button", { name: "Download results" })).toBeTruthy();
    list.mockResolvedValue([{ ...bad, createdAt: bad.at }] as never);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(screen.getByLabelText("Deployment")).getAllByRole("option")).toHaveLength(2));
  });

  it("searches one deployment over all of its time, one source, one container", async () => {
    const get = vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer({ containers: ["web-1", "worker-1"] }));
    show();
    const container = (await screen.findByLabelText("Container")) as HTMLSelectElement;
    fireEvent.change(container, { target: { value: "worker-1" } });
    await waitFor(() => expect(within(screen.getByLabelText("Deployment")).getAllByRole("option")).toHaveLength(3));
    fireEvent.change(screen.getByLabelText("Deployment"), { target: { value: bad.id } });
    expect(screen.queryByLabelText("Window")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    fireEvent.click(screen.getByRole("button", { name: "Running app" })); // the last source stays on
    expect(screen.getByRole("button", { name: "Running app" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(get.mock.calls[1][1]).toMatchObject({ deployment: bad.id, container: "worker-1", source: "run", since: undefined });
  });

  it("on a phone the filters fold behind one button that counts them", async () => {
    mobile = true;
    vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer());
    show();
    const button = screen.getByRole("button", { name: "Filters" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Build" })).toBeNull();
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    fireEvent.change(screen.getByLabelText("Window"), { target: { value: "1" } });
    expect(screen.getByRole("button", { name: "Filters (2)" })).toBeTruthy();
  });

  it("has one gold button, none when another card holds it", async () => {
    vi.spyOn(api, "searchAppLogs").mockResolvedValue(answer());
    const gold = () => screen.getAllByRole("button").filter((b) => b.style.background === "var(--c-a)").map((b) => b.textContent);
    const { unmount } = show();
    await screen.findByRole("button", { name: "Download results" });
    expect(gold()).toEqual(["Search"]);
    unmount();
    show({ quiet: true });
    expect(gold()).toEqual([]);
  });

  it("has a text for every key it uses", () => {
    const texts = apps.logFinder as Record<string, string>;
    const src = readFileSync(path.resolve(__dirname, "log-history-card.tsx"), "utf8");
    const used = [...src.matchAll(/["'`]apps\.logFinder\.([A-Za-z0-9_]+)["'`]/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(30);
    const dynamic = [...["run", "build"].map((s) => `source_${s}`), ...[1, 6, 24, 72, 168].map((h) => `window_${h}`), ...["QUEUED", "RUNNING", "SUCCESS", "FAILED", "CANCELLED"].map((s) => `status_${s}`)];
    expect([...used, ...dynamic].filter((k) => !texts[k])).toEqual([]);
  });
});
