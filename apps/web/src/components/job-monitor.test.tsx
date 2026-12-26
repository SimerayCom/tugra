import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { Heartbeat, Monitor } from "../lib/types";
import { ConfirmProvider } from "./confirm";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/monitors/m1" }));

import { JobMonitorDetail } from "./job-monitor";

const OLD = "https://hub.example.com/webhooks/heartbeat/old-token";
const NEW = "https://hub.example.com/webhooks/heartbeat/new-token";
const job = (o: object = {}) => ({ everySec: 86400, cron: null, timezone: null, graceSec: 1800, state: "up", failed: false, lastPingAt: "2026-12-26T03:00:00Z", nextExpectedAt: "2026-12-27T03:00:00Z", ...o });
const mon = (o: object = {}) => ({ id: "m1", name: "nightly backup", type: "HEARTBEAT", enabled: true, canWrite: true, teamId: "t1", channelIds: [], job: job(), ...o }) as unknown as Monitor;
const beat = (o: object = {}) => ({ ts: Date.UTC(2026, 11, 26, 3), status: "UP", ms: 0, msg: null, cause: null, ...o }) as unknown as Heartbeat;

let getUrl: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  getUrl = vi.spyOn(api, "getMonitorPingUrl").mockResolvedValue({ url: OLD });
  vi.spyOn(api, "listChannels").mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const show = (m: Monitor, beats: Heartbeat[] | null = [], retryBeats?: () => void) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <ConfirmProvider>
          <JobMonitorDetail monitor={m} beats={beats ?? undefined} retryBeats={retryBeats} />
        </ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
const status = () => screen.getByTestId("job-status");

describe("the page of a scheduled job's monitor", () => {
  it("before the first ping it waits: not green, not an outage, and it shows the address to add", async () => {
    show(mon({ job: job({ state: "waiting", lastPingAt: null, nextExpectedAt: null }) }));
    expect(status()).toHaveTextContent("Waiting for first ping");
    expect(status().style.color).toBe("var(--c-tx3)");
    expect(screen.getByTestId("job-now")).toHaveTextContent("Alerts start after the first ping.");
    expect(await screen.findByText(OLD)).toBeInTheDocument();
    expect(screen.getByText(/^0 3 \* \* \* if \/path\/to\/job\.sh/)).toBeInTheDocument();
    expect(screen.getByText(`curl -fsS ${OLD}`)).toBeInTheDocument();
  });

  it("a failure the job reported shows the end of its output; silence does not", () => {
    show(mon({ job: job({ state: "down", failed: true }) }), [beat({ status: "DOWN", cause: "job:failed", msg: "disk quota exceeded" })]);
    expect(status()).toHaveTextContent("Down (job reported failure)");
    expect(screen.getByText("disk quota exceeded")).toBeInTheDocument();
    cleanup();
    show(mon({ job: job({ state: "down" }) }), [beat({ status: "DOWN", msg: "no ping" })]);
    expect(status()).toHaveTextContent("Down (no ping)");
    expect(screen.queryByText("no ping")).toBeNull();
  });

  it("names a time that is still to come the next one, also when the last ping did not come", () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    show(mon({ job: job({ state: "down", nextExpectedAt: at(3600_000) }) }));
    expect(screen.getByText("Next expected")).toBeInTheDocument();
    expect(screen.queryByText("Was expected")).toBeNull();
    cleanup();
    show(mon({ job: job({ state: "late", nextExpectedAt: at(-60_000) }) }));
    expect(screen.getByText("Was expected")).toBeInTheDocument();
  });

  it("does not say that there are no pings before they are read, or when they could not be", () => {
    show(mon(), null);
    expect(screen.queryByText("No pings yet.")).toBeNull();
    cleanup();
    const retry = vi.fn();
    show(mon({ canWrite: false }), null, retry);
    expect(screen.queryByText("No pings yet.")).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    expect(retry).toHaveBeenCalled();
    cleanup();
    show(mon(), []);
    expect(screen.getByText("No pings yet.")).toBeInTheDocument();
  });

  it("Replace URL asks first, then the page shows only the new address", async () => {
    const replace = vi.spyOn(api, "replaceMonitorPingUrl").mockResolvedValue({ url: NEW });
    show(mon());
    await screen.findByText(OLD);
    fireEvent.click(screen.getByRole("button", { name: "Replace URL" }));
    expect(await screen.findByText("The old address stops working at once. Update every job that uses it.")).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "Replace URL" }).at(-1)!);
    expect(await screen.findByText(NEW)).toBeInTheDocument();
    await waitFor(() => expect(document.body.textContent).not.toContain("old-token"));
  });

  it("someone who may only look gets the content, no button, and the address is not even asked for", async () => {
    show(mon({ canWrite: false }), [beat()]);
    expect(status()).toHaveTextContent("Up");
    expect(screen.getByText("Ping received")).toBeInTheDocument();
    expect(screen.getByText("Your role can view this but not change it. Ask a team owner.")).toBeInTheDocument();
    expect(screen.getByText("The ping address is hidden. Ask a team member with write access.")).toBeInTheDocument();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(getUrl).not.toHaveBeenCalled();
  });

  it("has one main button: Save, the address while no ping came yet, the missed pings while they do not come", async () => {
    const gold = () => screen.getAllByRole("button").filter((b) => b.style.background === "var(--c-a)").map((b) => b.textContent);
    show(mon());
    await screen.findByText(OLD);
    expect(gold()).toEqual(["Save"]);
    cleanup();
    show(mon({ job: job({ state: "waiting", lastPingAt: null, nextExpectedAt: null }) }));
    await screen.findByText(OLD);
    expect(gold()).toEqual(["Copy address"]);
    cleanup();
    show(mon({ job: job({ state: "down" }) }), [beat({ status: "DOWN" })]);
    await screen.findByText(OLD);
    expect(gold()).toEqual(["View missed pings"]);
    const to = vi.fn();
    document.getElementById("job-history")!.scrollIntoView = to;
    fireEvent.click(screen.getByRole("button", { name: "View missed pings" }));
    expect(to).toHaveBeenCalled();
  });

  it("channels that could not be read are not called missing, and can be asked for again", async () => {
    const list = vi.spyOn(api, "listChannels").mockRejectedValue(new Error("x"));
    show(mon());
    expect(await screen.findByText("The channels could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByText(/^No notification channels/)).toBeNull();
    list.mockResolvedValue([{ id: "c1", name: "Ops mail", teamId: "t1" }] as never);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Ops mail")).toBeInTheDocument();
  });

  it("a crontab line that cannot keep the interval says so, and a cron monitor names its time zone", async () => {
    show(mon({ job: job({ everySec: 5400 }) }));
    expect(await screen.findByText(/^A crontab cannot run a job exactly every 90 minutes/)).toBeInTheDocument();
    cleanup();
    show(mon({ job: job({ everySec: null, cron: "15 2 * * *", timezone: "Europe/Istanbul" }) }));
    expect(await screen.findByText(/^The times are in Europe\/Istanbul\./)).toBeInTheDocument();
    expect(screen.getByText(/^15 2 \* \* \* /)).toBeInTheDocument();
  });
});
