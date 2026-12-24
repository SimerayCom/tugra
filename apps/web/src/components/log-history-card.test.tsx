import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { LogHistoryCard } from "./log-history-card";
import { api } from "../lib/api";

afterEach(cleanup);
let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.restoreAllMocks();
});
const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={qc}><I18nProvider>{ui}</I18nProvider></QueryClientProvider>);

describe("LogHistoryCard", () => {
  it("searches the chosen window for the text and shows the lines", async () => {
    const get = vi.spyOn(api, "getAppLogHistory").mockResolvedValue({ output: "2026-12-02T18:21:00Z stderr ERROR login failed\n", stored: true });
    wrap(<LogHistoryCard id="a1" />);
    fireEvent.change(screen.getByLabelText("Contains"), { target: { value: " ERROR " } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(screen.getByText(/ERROR login failed/)).toBeTruthy());
    expect(screen.getByText(/ERROR login failed/).getAttribute("data-level")).toBe("error");
    const [id, q] = get.mock.calls[0];
    expect(id).toBe("a1");
    expect(q.q).toBe("ERROR");
    expect(q.limit).toBe(1000);
    expect(q.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/); // second precision, what the hub accepts
    expect(screen.getByText("Lines found: 1 (newest last)")).toBeTruthy();
  });

  it("says when the server keeps nothing for the app yet, and when nothing matches", async () => {
    const get = vi.spyOn(api, "getAppLogHistory").mockResolvedValueOnce({ output: "", stored: false });
    wrap(<LogHistoryCard id="a1" />);
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(screen.getByText(/Nothing is stored for this app yet/)).toBeTruthy());
    get.mockResolvedValueOnce({ output: "", stored: true });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(screen.getByText("No line in this window matches.")).toBeTruthy());
  });
});
