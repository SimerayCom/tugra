import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { ConfirmProvider } from "./confirm";

const who = vi.hoisted(() => ({ owner: true }));
vi.mock("../lib/auth", () => ({ useAuth: () => ({ user: { isInstanceOwner: who.owner } }) }));

import { ProxyLabelsToggle } from "./proxy-labels-toggle";
import { api } from "../lib/api";

afterEach(cleanup);
let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.restoreAllMocks();
  who.owner = true;
});
const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ConfirmProvider>{ui}</ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("ProxyLabelsToggle", () => {
  it("is not there for anyone but the instance owner", () => {
    who.owner = false;
    const { container } = wrap(<ProxyLabelsToggle id="a1" allow={false} framed />);
    expect(container.textContent).toBe("");
  });

  it("asks before allowing, then sets the grant; turning it off needs no confirmation", async () => {
    const set = vi.spyOn(api, "setAppAllowProxyLabels").mockResolvedValue({ ok: true });
    wrap(<ProxyLabelsToggle id="a1" allow={false} />);
    fireEvent.click(screen.getByLabelText(/traefik\.\* labels/));
    expect(set).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", true));
    cleanup();
    wrap(<ProxyLabelsToggle id="a1" allow />);
    expect(screen.getByRole("alert").textContent).toMatch(/route any hostname/);
    fireEvent.click(screen.getByLabelText(/traefik\.\* labels/));
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", false));
  });

  it("a compose app gets it as its own card", () => {
    wrap(<ProxyLabelsToggle id="a1" allow={false} framed />);
    expect(screen.getByText("Proxy labels")).toBeTruthy();
  });
});
