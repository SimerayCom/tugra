import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import type { PublicUser } from "../../../lib/types";

const h = vi.hoisted(() => ({ user: { isInstanceOwner: true } as Partial<PublicUser>, reload: vi.fn() }));
vi.mock("../../../lib/auth", () => ({ useAuth: () => ({ user: h.user, reload: h.reload }) }));

import { HubTimeZoneCard } from "./hub-timezone-card";

const wrap = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <I18nProvider>
        <HubTimeZoneCard />
      </I18nProvider>
    </QueryClientProvider>,
  );

const settings = (defaultTimezone: string | null) => ({ apiEnabled: true, apiAllowedIps: [], publicUrl: null, acmeEmail: null, defaultTimezone });

describe("HubTimeZoneCard", () => {
  beforeEach(() => {
    h.user = { isInstanceOwner: true };
    h.reload.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("renders nothing for a non-owner and never fetches", () => {
    h.user = { isInstanceOwner: false };
    const get = vi.spyOn(api, "getInstanceSettings");
    wrap();
    expect(screen.queryByText("Hub default time zone")).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("shows the stored zone, with 'Not set (UTC)' as the first option", async () => {
    vi.spyOn(api, "getInstanceSettings").mockResolvedValue(settings("Europe/Istanbul"));
    wrap();
    const sel = (await screen.findByLabelText("Hub default time zone")) as HTMLSelectElement;
    await waitFor(() => expect(sel.value).toBe("Europe/Istanbul"));
    expect(sel.options[0].textContent).toBe("Not set (UTC)");
    expect(sel.options[0].value).toBe("");
  });

  it("saves the chosen zone as the hub default and refreshes the profile", async () => {
    vi.spyOn(api, "getInstanceSettings").mockResolvedValue(settings(null));
    const upd = vi.spyOn(api, "updateInstanceSettings").mockResolvedValue(settings("Asia/Tokyo"));
    wrap();
    const sel = (await screen.findByLabelText("Hub default time zone")) as HTMLSelectElement;
    await waitFor(() => expect(sel.disabled).toBe(false));
    fireEvent.change(sel, { target: { value: "Asia/Tokyo" } });
    await waitFor(() => expect(upd).toHaveBeenCalledWith({ defaultTimezone: "Asia/Tokyo" }));
    await waitFor(() => expect(h.reload).toHaveBeenCalled());
  });

  it("clears the default with the first option (null)", async () => {
    vi.spyOn(api, "getInstanceSettings").mockResolvedValue(settings("Asia/Tokyo"));
    const upd = vi.spyOn(api, "updateInstanceSettings").mockResolvedValue(settings(null));
    wrap();
    const sel = (await screen.findByLabelText("Hub default time zone")) as HTMLSelectElement;
    await waitFor(() => expect(sel.value).toBe("Asia/Tokyo"));
    fireEvent.change(sel, { target: { value: "" } });
    await waitFor(() => expect(upd).toHaveBeenCalledWith({ defaultTimezone: null }));
  });
});
