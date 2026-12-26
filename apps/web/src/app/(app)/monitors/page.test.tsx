import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import type { Monitor, Team } from "../../../lib/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/monitors" }));

import MonitorsPage from "./page";

afterEach(cleanup);

beforeEach(() => {
  vi.spyOn(api, "listMonitors").mockResolvedValue([]);
  vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Core" }] as unknown as Team[]);
  vi.spyOn(api, "listServers").mockResolvedValue([]);
  vi.spyOn(api, "listChannels").mockResolvedValue([]);
});
afterEach(() => vi.restoreAllMocks());

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <I18nProvider>
        <MonitorsPage />
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("MonitorsPage: a monitor for a scheduled job", () => {
  it("asks when to expect a ping and nothing about a target, then says in a sentence what will happen, and sends that", async () => {
    const create = vi.spyOn(api, "createMonitor").mockResolvedValue({ id: "m9", type: "HEARTBEAT" } as unknown as Monitor);
    show();
    await screen.findByRole("option", { name: "Core" });
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "HEARTBEAT" } });
    expect(screen.getByText("Get told when a scheduled job stops running.")).toBeInTheDocument();
    expect(screen.queryByLabelText("URL")).toBeNull();
    expect(screen.queryByLabelText("Recovery checks")).toBeNull();
    expect(screen.getByText("Expects a ping every day. Alerts when one is more than 30 minutes late.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "nightly backup" } });
    const every = screen.getByLabelText("Expect a ping every");
    fireEvent.change(every, { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Expect a ping every, unit"), { target: { value: "hours" } });
    expect(screen.getByText("Expects a ping every 2 hours. Alerts when one is more than 30 minutes late.")).toBeInTheDocument();
    fireEvent.submit(every.closest("form")!);
    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: "nightly backup", type: "HEARTBEAT", teamId: "t1", channelIds: [], everySec: 7200, graceSec: 1800 }));
  });
});

describe("MonitorsPage — create form recovery checks", () => {
  async function submitWith(typed: string) {
    const create = vi.spyOn(api, "createMonitor").mockResolvedValue({ id: "m9" } as unknown as Monitor);
    show();
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Marketing site" } });
    fireEvent.change(await screen.findByLabelText("URL"), { target: { value: "https://example.com" } });
    await screen.findByRole("option", { name: "Core" });
    const input = screen.getByLabelText("Recovery checks") as HTMLInputElement;
    fireEvent.change(input, { target: { value: typed } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(create).toHaveBeenCalled());
    return create.mock.calls[0][0];
  }

  it("starts at 2 and sends it with the new monitor", async () => {
    show();
    expect(((await screen.findByLabelText("Recovery checks")) as HTMLInputElement).value).toBe("2");
    cleanup();
    expect((await submitWith("2")).recoveryChecks).toBe(2);
  });

  it("has the same input attributes as the edit form: no native min/max/step that would block the submit", async () => {
    show();
    const input = (await screen.findByLabelText("Recovery checks")) as HTMLInputElement;
    expect(input.min).toBe("");
    expect(input.max).toBe("");
    expect(input.getAttribute("inputmode")).toBe("numeric");
  });

  it.each([["50", 10], ["2.5", 3], ["0", 1], ["", 2]])("clamps %j to %i like the edit form", async (typed, sent) => {
    expect((await submitWith(typed)).recoveryChecks).toBe(sent);
  });
});
