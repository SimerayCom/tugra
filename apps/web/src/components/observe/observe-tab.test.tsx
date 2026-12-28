import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../i18n/provider";
import { api } from "../../lib/api";
import type { ErrorSource } from "../../lib/app-errors";
import type { ObserveSettings } from "../../lib/observe";
import type { Application, BackupDestination } from "../../lib/types";
import { ToastProvider } from "../toast";
import { ObserveTab } from "./observe-tab";

const app = { id: "a1", teamId: "t1", source: "IMAGE" } as Application;
const bucket = { id: "d1", name: "Main", type: "S3", teamId: "t1", s3Bucket: "bkt", canWrite: true } as BackupDestination;
const settings = (over: Partial<ObserveSettings> = {}): ObserveSettings => ({
  enabled: false, configured: false, destinationId: null, destinationName: null, retentionDays: 7, maxMb: 500, endpoint: "https://hub.example.com/webhooks/otlp", storedBytes: 0, oldestAt: null, lastAt: null, error: null, onHold: null, ...over,
});
const on = (over: Partial<ObserveSettings> = {}) => settings({ enabled: true, configured: true, destinationId: "d1", destinationName: "Main", lastAt: "2026-12-26T20:00:00Z", storedBytes: 1024 * 1024, ...over });
const wrap = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><ToastProvider><ObserveTab app={app} /></ToastProvider></I18nProvider>
    </QueryClientProvider>,
  );
const read = { partial: false, since: 0 };
const traceId = "ab".repeat(16);

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("ObserveTab", () => {
  it("is off at first, offers only S3 destinations and turns on with the chosen one", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(settings());
    vi.spyOn(api, "listDestinations").mockResolvedValue([bucket, { ...bucket, id: "d2", name: "Files", type: "SFTP" } as BackupDestination]);
    const set = vi.spyOn(api, "setObserve").mockResolvedValue(on({ lastAt: null, storedBytes: 0 }));
    wrap();
    const start = await screen.findByRole("button", { name: "Turn on" });
    expect(start).toBeDisabled();
    await screen.findByRole("option", { name: "Main (bkt)" });
    expect(screen.queryByRole("option", { name: /Files/ })).toBeNull();
    fireEvent.change(screen.getByLabelText("S3 destination"), { target: { value: "d1" } });
    fireEvent.change(screen.getByLabelText("Keep for (days)"), { target: { value: "0" } });
    expect(start).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Keep for (days)"), { target: { value: "14" } });
    fireEvent.click(start);
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", { enabled: true, destinationId: "d1", retentionDays: 14, maxMb: 500 }));
    expect(await screen.findByText(/Waiting for the first data/)).toBeTruthy();
  });

  it("cannot be turned on while the hub has no public address", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(settings({ endpoint: null, destinationId: "d1" }));
    vi.spyOn(api, "listDestinations").mockResolvedValue([bucket]);
    wrap();
    expect(await screen.findByText(/public address is not set/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeDisabled();
  });

  it("can be turned off after its destination was deleted", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on({ destinationId: null, destinationName: null }));
    vi.spyOn(api, "getObserveTraces").mockResolvedValue({ traces: [], count: 0, failed: 0, p50: null, p95: null, ...read });
    vi.spyOn(api, "listDestinations").mockResolvedValue([]);
    const set = vi.spyOn(api, "setObserve").mockResolvedValue(settings({ configured: true }));
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", { enabled: false, retentionDays: 7, maxMb: 500 }));
  });

  it("says that the stored data is left alone when the settings are missing, above the form that ends it, and not otherwise", async () => {
    vi.spyOn(api, "listDestinations").mockResolvedValue([bucket]);
    const get = vi.spyOn(api, "getObserve").mockResolvedValue(settings({ storedBytes: 2 * 1024 * 1024, onHold: "no_settings" }));
    wrap();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/The settings of this app are missing/);
    expect(alert.textContent).toContain("2");
    const start = screen.getByRole("button", { name: "Turn on" });
    expect(alert.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
    get.mockResolvedValue(settings());
    wrap();
    await screen.findByRole("button", { name: "Turn on" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says that limits which cannot be right stop the clean-up", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on({ retentionDays: 0, onHold: "bad_limits" }));
    vi.spyOn(api, "getObserveTraces").mockResolvedValue({ traces: [], count: 0, failed: 0, p50: null, p95: null, ...read });
    vi.spyOn(api, "listErrorSources").mockResolvedValue([]);
    wrap();
    expect((await screen.findByRole("alert")).textContent).toMatch(/days or the size to keep are not valid/);
  });

  it("leads to the errors that were found in the data of this app", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on());
    vi.spyOn(api, "getObserveTraces").mockResolvedValue({ traces: [], count: 0, failed: 0, p50: null, p95: null, ...read });
    vi.spyOn(api, "listErrorSources").mockResolvedValue([{ id: "s2", appId: "other", open: 9 }, { id: "s1", appId: "a1", open: 3 }] as ErrorSource[]);
    wrap();
    expect((await screen.findByRole("link", { name: "3 open errors" })).getAttribute("href")).toBe("/errors?source=s1");
  });

  it("reads the token only when it is asked for", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on({ lastAt: null }));
    const env = vi.spyOn(api, "getObserveEnv").mockResolvedValue({ env: { OTEL_EXPORTER_OTLP_HEADERS: "x-tugra-token=abc" } });
    wrap();
    const show = await screen.findByRole("button", { name: "Show the variables" });
    expect(env).not.toHaveBeenCalled();
    fireEvent.click(show);
    expect(await screen.findByText("OTEL_EXPORTER_OTLP_HEADERS=x-tugra-token=abc")).toBeTruthy();
  });

  it("lists traces, opens one with its steps and goes on to its log lines", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on());
    vi.spyOn(api, "getObserveTraces").mockResolvedValue({ traces: [{ id: traceId, name: "GET /orders", service: "api", at: 1000, ms: 120, spans: 2, errors: 1 }], count: 1, failed: 1, p50: 120, p95: 120, ...read });
    const one = vi.spyOn(api, "getObserveTrace").mockResolvedValue({ id: traceId, ...read, spans: [
      { id: "s1", parent: null, name: "GET /orders", service: "api", kind: 2, at: 1000, ms: 120, error: false, message: "", attributes: {}, events: [] },
      { id: "s2", parent: "s1", name: "SELECT orders", service: "api", kind: 3, at: 1010, ms: 90, error: true, message: "timeout", attributes: { "db.system": "postgresql" }, events: [] },
    ] });
    const logs = vi.spyOn(api, "getObserveLogs").mockResolvedValue({ lines: [{ at: 1005, service: "api", level: "error", message: "query failed", trace: traceId, attributes: {} }], ...read });
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: /GET \/orders/ }));
    await waitFor(() => expect(one).toHaveBeenCalledWith("a1", traceId, 1000));
    fireEvent.click(await screen.findByRole("button", { name: /SELECT orders/ }));
    expect(screen.getByText("timeout")).toBeTruthy();
    expect(screen.getByText("db.system")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Its log lines" }));
    expect(await screen.findByText("query failed")).toBeTruthy();
    expect(logs.mock.calls[0]![1]).toMatchObject({ trace: traceId });
  });

  it("says when a view does not reach back all the way, and when storing fails", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on({ error: "the object store answered 403 (AccessDenied)" }));
    vi.spyOn(api, "getObserveTraces").mockResolvedValue({ traces: [], count: 0, failed: 0, p50: null, p95: null, partial: true, since: 1000 });
    wrap();
    expect(await screen.findByText(/AccessDenied/)).toBeTruthy();
    expect(await screen.findByText(/more data than one view reads/)).toBeTruthy();
    expect(screen.getByText("No traces in this time range.")).toBeTruthy();
  });

  it.each([["unavailable", /next try/], ["refused", /Correct the destination/], ["old_destination", /used before/]] as const)("says what data that could not be stored waits for: %s", async (why, words) => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on({ error: "the object store answered 503 (SlowDown)", retry: { why, at: "2026-12-28T20:30:00.000Z" } }));
    vi.spyOn(api, "getObserveTraces").mockResolvedValue({ traces: [], count: 0, failed: 0, p50: null, p95: null, ...read });
    wrap();
    expect(await screen.findByText(/SlowDown/)).toHaveTextContent(words);
  });

  it("asks for one metric by its name", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on());
    vi.spyOn(api, "getObserveTraces").mockResolvedValue({ traces: [], count: 0, failed: 0, p50: null, p95: null, ...read });
    const names = [{ name: "http.requests", unit: "1", kind: "counter" as const }];
    const get = vi.spyOn(api, "getObserveMetrics").mockImplementation(async (_id, f) => ({ names, metric: f.name ? { name: f.name, unit: "1", shows: "perSecond", times: [0, 60_000], series: [{ service: "api", values: [null, 2] }] } : null, ...read }));
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Metrics" }));
    fireEvent.change(await screen.findByLabelText("Metric"), { target: { value: "http.requests" } });
    expect(await screen.findByText(/added per second/)).toBeTruthy();
    expect(get.mock.calls.at(-1)![1]).toMatchObject({ name: "http.requests" });
  });

  it("reads the view again when it is asked to", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on());
    const list = vi.spyOn(api, "getObserveTraces").mockResolvedValue({ traces: [], count: 0, failed: 0, p50: null, p95: null, ...read });
    wrap();
    await screen.findByText("No traces in this time range.");
    const before = list.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(list.mock.calls.length).toBe(before + 1));
  });

  it("keeps showing what is stored after it was turned off", async () => {
    vi.spyOn(api, "getObserve").mockResolvedValue(on({ enabled: false }));
    vi.spyOn(api, "listDestinations").mockResolvedValue([bucket]);
    const list = vi.spyOn(api, "getObserveTraces").mockResolvedValue({ traces: [], count: 0, failed: 0, p50: null, p95: null, ...read });
    wrap();
    expect(await screen.findByRole("button", { name: "Turn on" })).toBeTruthy();
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
  });
});
