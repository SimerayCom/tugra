import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { api } from "../../../../lib/api";
import { emitToast, subscribeToast } from "../../../../lib/toast-bus";
import type { Monitor } from "../../../../lib/types";

vi.mock("next/navigation", () => ({ useParams: () => ({ id: "m1" }) }));

import MonitorDetailPage from "./page";

const MON = {
  id: "m1", name: "Marketing site", type: "http", target: "https://example.com", status: "UP", canWrite: true, teamId: "t1",
  intervalSec: 30, retries: 0, timeoutMs: 10000, enabled: true, channelIds: [],
} as unknown as Monitor;

afterEach(cleanup);

let toasts: string[];
let off: () => void;
beforeEach(() => {
  toasts = [];
  off = subscribeToast((x) => toasts.push(x.message));
  vi.spyOn(api, "getMonitor").mockResolvedValue(MON);
  vi.spyOn(api, "getHeartbeats").mockResolvedValue([]);
  vi.spyOn(api, "getUptime").mockResolvedValue({ percent: 100, total: 1 });
  vi.spyOn(api, "listChannels").mockResolvedValue([]);
});
afterEach(() => {
  off();
  vi.restoreAllMocks();
});

const show = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
          // Mirrors lib/providers.tsx: meta.successMessage becomes a success toast.
          mutationCache: new MutationCache({
            onSuccess: (_d, _v, _c, m) => {
              const msg = m.meta?.successMessage;
              if (typeof msg === "string" && msg) emitToast(msg, "success");
            },
          }),
        })
      }
    >
      <I18nProvider>
        <MonitorDetailPage />
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("MonitorDetailPage — feedback", () => {
  it("Check now answers with the result (status + latency)", async () => {
    vi.spyOn(api, "checkMonitor").mockResolvedValue({ status: "UP", ms: 123, msg: "" });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Check now" }));
    await waitFor(() => expect(toasts).toContain("Marketing site is up (123 ms)"));
  });

  it("saving the settings toasts", async () => {
    vi.spyOn(api, "updateMonitor").mockResolvedValue(MON);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => expect(toasts).toContain("Monitor settings saved"));
  });
});

describe("MonitorDetailPage — recovery checks field", () => {
  it("shows the field with its hint, defaulting to 2 for a monitor that does not carry the value", async () => {
    show();
    const input = (await screen.findByLabelText("Recovery checks")) as HTMLInputElement;
    expect(input.value).toBe("2");
    // No native min/max/step: the create form uses the same field, and both clamp instead of blocking.
    expect(input.min).toBe("");
    expect(input.max).toBe("");
    expect(input.getAttribute("inputmode")).toBe("numeric");
    expect(screen.getByText(/Good checks in a row before a down monitor counts as recovered/)).toBeTruthy();
  });

  it("starts from the monitor's stored value and sends the edited value on save", async () => {
    vi.mocked(api.getMonitor).mockResolvedValue({ ...MON, recoveryChecks: 3 } as Monitor);
    const update = vi.spyOn(api, "updateMonitor").mockResolvedValue(MON);
    show();
    const input = (await screen.findByLabelText("Recovery checks")) as HTMLInputElement;
    expect(input.value).toBe("3");
    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][1]).toMatchObject({ recoveryChecks: 5, retries: 0 });
  });

  it.each([["50", 10], ["2.5", 3], ["0", 1], ["", 2]])("sends %j as %i", async (typed, sent) => {
    const update = vi.spyOn(api, "updateMonitor").mockResolvedValue(MON);
    show();
    const input = (await screen.findByLabelText("Recovery checks")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: typed } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][1].recoveryChecks).toBe(sent);
  });
});

describe("MonitorDetailPage — Cloudflare origin failures", () => {
  it("labels a 522 heartbeat as Cloudflare <-> origin with the likely cause", async () => {
    vi.spyOn(api, "getHeartbeats").mockResolvedValue([
      { ts: 1, status: "DOWN", ms: 30, msg: "HTTP 522 (Cloudflare <-> origin)", cause: "cf:522", important: true },
    ]);
    show();
    expect(await screen.findByText("Cloudflare ↔ origin")).toBeTruthy();
    expect(screen.getByText(/a firewall blocks Cloudflare/)).toBeTruthy();
  });

  it("shows no label for an ordinary failure", async () => {
    vi.spyOn(api, "getHeartbeats").mockResolvedValue([{ ts: 1, status: "DOWN", ms: 30, msg: "HTTP 503", cause: null, important: true }]);
    show();
    await screen.findByText("HTTP 503");
    expect(screen.queryByText("Cloudflare ↔ origin")).toBeNull();
  });

  it("Check now adds the likely cause to the failure toast", async () => {
    vi.spyOn(api, "checkMonitor").mockResolvedValue({ status: "DOWN", ms: 40, msg: "HTTP 525 (Cloudflare <-> origin)", cause: "cf:525" });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Check now" }));
    await waitFor(() => expect(toasts.some((x) => x.includes("SSL mode") || x.includes("secure handshake"))).toBe(true));
  });
});

describe("MonitorDetailPage — address", () => {
  it("lets the owner change the address of a monitor they made, and sends it only when it changed", async () => {
    const update = vi.spyOn(api, "updateMonitor").mockResolvedValue(MON);
    show();
    const input = (await screen.findByLabelText("Address")) as HTMLInputElement;
    expect(input.value).toBe("https://example.com");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect("target" in update.mock.calls[0][1]).toBe(false);
    fireEvent.change(input, { target: { value: " https://example.com/healthz " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][1]).toMatchObject({ target: "https://example.com/healthz" });
  });

  it("shows the app's own monitor follows the app instead of an address field", async () => {
    vi.mocked(api.getMonitor).mockResolvedValue({ ...MON, type: "HTTP", auto: true, appId: "app1" } as Monitor);
    show();
    expect(await screen.findByText(/follows the app's domain and its HTTP health check path/)).toBeTruthy();
    expect(screen.queryByLabelText("Address")).toBeNull();
  });

  it("has no address field for a metric monitor", async () => {
    vi.mocked(api.getMonitor).mockResolvedValue({ ...MON, type: "METRIC", metric: "DISK", thresholdPct: 90 } as unknown as Monitor);
    show();
    await screen.findByLabelText("Recovery checks");
    expect(screen.queryByLabelText("Address")).toBeNull();
  });
});
