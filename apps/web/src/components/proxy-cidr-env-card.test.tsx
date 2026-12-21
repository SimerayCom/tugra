import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { ProxyCidrEnvCard } from "./proxy-cidr-env-card";
import { api } from "../lib/api";

afterEach(cleanup);
let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.restoreAllMocks();
});
const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={qc}><I18nProvider>{ui}</I18nProvider></QueryClientProvider>);

describe("ProxyCidrEnvCard (T003)", () => {
  it("off by default; turning it on saves the opt-in", async () => {
    const set = vi.spyOn(api, "setAppProxyCidrEnv").mockResolvedValue({ ok: true });
    wrap(<ProxyCidrEnvCard id="a1" enabled={false} />);
    const box = screen.getByRole("checkbox") as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", true));
  });
  it("a compose app gets the reason, no switch", () => {
    wrap(<ProxyCidrEnvCard id="a1" enabled={false} disabledReason="Not for compose apps." />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("Not for compose apps.")).toBeTruthy();
  });
});
