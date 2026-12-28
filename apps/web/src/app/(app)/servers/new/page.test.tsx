import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { api } from "../../../../lib/api";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));

import NewServerPage from "./page";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
beforeEach(() => {
  vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Team One", role: "OWNER" }] as never);
  vi.spyOn(api, "listCloudCredentials").mockResolvedValue([]);
});
const wrap = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <NewServerPage />
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("Add server page", () => {
  it("has the guide '?' at the top right and the access help behind a closed disclosure", () => {
    wrap();
    expect(screen.getByRole("link", { name: "Guide: Add a server" }).getAttribute("href")).toBe("https://tugra.io/docs/add-a-server");
    const d = screen.getByText("Can't reach the server?").closest("details") as HTMLDetailsElement;
    expect(d.open).toBe(false);
    expect(within(d).getAllByRole("listitem")).toHaveLength(4);
  });

  it("opens with the name and team the import step passed along, ignoring a team that is not yours", async () => {
    window.history.replaceState(null, "", "/servers/new?name=Box%20One&team=t1");
    wrap();
    expect((await screen.findByDisplayValue("Box One")) as HTMLInputElement).toBeTruthy();
    await screen.findByRole("option", { name: "Team One (Owner)" });
    await waitFor(() => expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("t1")); // the choice is made after the options are there
    cleanup();
    window.history.replaceState(null, "", "/servers/new?team=nope");
    wrap();
    await screen.findByRole("option", { name: "Team One (Owner)" });
    await waitFor(() => expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("t1")); // the first team, as always
    window.history.replaceState(null, "", "/");
  });

  it("keeps the guide link when switching to another tab", () => {
    wrap();
    fireEvent.click(screen.getByRole("tab", { name: "Add many" }));
    expect(screen.getByRole("link", { name: "Guide: Add a server" })).toBeTruthy();
  });
});

describe("ordering a server at Contabo", () => {
  const offer = {
    provider: "contabo", periodMonths: 1, currency: "EUR", vatIncluded: true, priceDate: "2026-11-25", priceSource: "https://contabo.com/en/vps/",
    locations: [{ value: "eu", label: "European Union" }], images: [{ value: "ubuntu-24.04", label: "Ubuntu 24.04" }], defaultImage: "ubuntu-24.04",
    plans: [{ value: "cloud-vps-4", label: "Cloud VPS 4", cores: 4, memoryGb: 8, diskGb: 100, monthlyCents: 550 }, { value: "cloud-vps-6", label: "Cloud VPS 6", cores: 6, memoryGb: 12, diskGb: 200, monthlyCents: 750 }],
  };
  const open = async () => {
    vi.spyOn(api, "listCloudCredentials").mockResolvedValue([{ id: "cc1", name: "Contabo main", provider: "contabo", teamId: "t1" }] as never);
    vi.spyOn(api, "getOrderOffer").mockResolvedValue(offer as never);
    wrap();
    fireEvent.click(screen.getByRole("tab", { name: "Provision from cloud" }));
    fireEvent.change(screen.getByLabelText(/^Server name/), { target: { value: "web" } });
    await screen.findByText("€5.50 a month, VAT included");
  };
  const button = () => screen.getByRole("button", { name: "Order server" }) as HTMLButtonElement;

  it("shows the price and the contract, and orders nothing before the price is agreed to", async () => {
    const order = vi.spyOn(api, "provisionServer").mockResolvedValue({ id: "s1" } as never);
    await open();
    expect(screen.getByText(/starts a contract of 1 month at Contabo/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Contabo's price list" }).getAttribute("href")).toBe(offer.priceSource);
    expect(button().disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "I order this server for €5.50 a month" }));
    expect(button().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Server type"), { target: { value: "cloud-vps-6" } });
    expect(await screen.findByText("€7.50 a month, VAT included")).toBeTruthy();
    expect(button().disabled).toBe(true); // another price: agreed to anew
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button());
    await waitFor(() =>
      expect(order).toHaveBeenCalledWith({ teamId: "t1", name: "web", cloudCredentialId: "cc1", provider: "contabo", location: "eu", serverType: "cloud-vps-6", order: { monthlyCents: 750, currency: "EUR", periodMonths: 1 } }),
    );
  });

  it("a failed order has to be agreed to again", async () => {
    vi.spyOn(api, "provisionServer").mockRejectedValue(new Error("contabo gave no clear answer"));
    await open();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button());
    expect((await screen.findByRole("alert")).textContent).toBe("contabo gave no clear answer");
    expect(button().disabled).toBe(true);
  });
});
