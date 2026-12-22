import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { ToastProvider } from "../../../../components/toast";
import { api } from "../../../../lib/api";
import { DomainOptionsCard, NetworkingCard } from "./app-detail-domain-cards";

afterEach(cleanup);
let qc: QueryClient;
const wrap = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ToastProvider>{ui}</ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => vi.restoreAllMocks());

describe("NetworkingCard", () => {
  const host = { host: "tugra_a1", port: 3000, networks: ["tugra-apps", "backend"], aliases: ["api"] };

  it("shows the internal address, its networks and aliases", () => {
    wrap(<NetworkingCard id="a1" internalHost={host} containerAlias="api" networks={["backend"]} />);
    expect(screen.getByText("tugra_a1:3000")).toBeTruthy();
    expect(screen.getByText(/Reachable from containers on: tugra-apps, backend/)).toBeTruthy();
    expect(screen.getByText(/Also resolves as: api/)).toBeTruthy();
  });

  it("explains when the address is unknown (custom --network)", () => {
    wrap(<NetworkingCard id="a1" internalHost={null} containerAlias={null} networks={[]} />);
    expect(screen.getByText(/manages its own networking/)).toBeTruthy();
  });

  it("Save is disabled until something changes, then sends a normalized, de-duplicated list and the alias", async () => {
    const set = vi.spyOn(api, "setAppNetworks").mockResolvedValue({ ok: true });
    wrap(<NetworkingCard id="a1" internalHost={host} containerAlias={null} networks={[]} />);
    expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("Extra networks"), { target: { value: "Backend\nbackend\n tugra-apps " } });
    fireEvent.change(screen.getByLabelText("Stable name"), { target: { value: "  API " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", { networks: ["backend", "tugra-apps"], containerAlias: "api" }));
  });

  it("a blank stable name clears it (null)", async () => {
    const set = vi.spyOn(api, "setAppNetworks").mockResolvedValue({ ok: true });
    wrap(<NetworkingCard id="a1" internalHost={host} containerAlias="api" networks={["backend"]} />);
    fireEvent.change(screen.getByLabelText("Stable name"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", { networks: ["backend"], containerAlias: null }));
  });

  it("is locked (inputs and Save disabled, explanation shown) when a raw --network owns networking", () => {
    wrap(<NetworkingCard id="a1" internalHost={null} containerAlias="api" networks={["backend"]} locked />);
    expect(screen.getByText(/Networking is managed by the --network flag in Docker options/)).toBeTruthy();
    expect(screen.getByLabelText("Stable name")).toHaveProperty("disabled", true);
    expect(screen.getByLabelText("Extra networks")).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
  });

  it("is not locked by default", () => {
    wrap(<NetworkingCard id="a1" internalHost={host} containerAlias={null} networks={[]} />);
    expect(screen.queryByText(/Networking is managed by the --network flag/)).toBeNull();
    expect(screen.getByLabelText("Stable name")).toHaveProperty("disabled", false);
  });
});

describe("DomainOptionsCard: Only through Cloudflare", () => {
  const props = { id: "a1", domain: "x.example.com", https: true, domainRedirect: null, securityHeaders: false, gzip: false, forwardAuth: null, pathPrefix: null, stripPrefix: true, rateLimit: null } as const;

  it("says, with the lock on, that Cloudflare's addresses are shared and a tunnel is the complete protection", () => {
    wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} />);
    expect(screen.getByText(/shared by all its customers/)).toBeTruthy();
    expect(screen.getByText(/Cloudflare Tunnel instead/)).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("never claims more than it does with the lock off, and hides the shared-address note", () => {
    wrap(<DomainOptionsCard {...props} ipAllowlist={[]} />);
    expect(screen.queryByText(/shared by all its customers/)).toBeNull();
    expect(screen.getByText(/come from Cloudflare's addresses/)).toBeTruthy();
  });

  it("shows when the running app does not have the lock (or the current Cloudflare ranges) yet, and applies it through a normal deploy on the button", async () => {
    const deploy = vi.spyOn(api, "deployApp").mockResolvedValue({} as never);
    wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} originLockOutdated />);
    const note = screen.getByRole("status").textContent ?? "";
    expect(note).toMatch(/does not have this lock yet, or its server has not received Cloudflare's current addresses/);
    expect(note).toMatch(/deploy/i);
    expect(note).toMatch(/Nothing restarts by itself/);
    fireEvent.click(screen.getByRole("button", { name: "Apply now" }));
    await waitFor(() => expect(deploy).toHaveBeenCalledWith("a1"));
  });

  it("offers Authenticated Origin Pulls only with the lock, says the zone needs it on, and saves it with the lock", async () => {
    const saveOpts = vi.spyOn(api, "setAppDomainOptions").mockResolvedValue({} as never);
    const { unmount } = wrap(<DomainOptionsCard {...props} ipAllowlist={[]} />);
    expect(screen.queryByLabelText(/Require Cloudflare's certificate/)).toBeNull();
    unmount();
    wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} />);
    const box = screen.getByLabelText(/Require Cloudflare's certificate/) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText(/Authenticated Origin Pulls/)).toBeTruthy();
    expect(screen.getByText(/turn it on for the zone first/)).toBeTruthy();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveOpts).toHaveBeenCalledWith("a1", expect.objectContaining({ ipAllowlist: ["cloudflare"], cloudflareAop: true })));
  });

  it("sends Authenticated Origin Pulls off when the lock is turned off", async () => {
    const saveOpts = vi.spyOn(api, "setAppDomainOptions").mockResolvedValue({} as never);
    wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} cloudflareAop />);
    expect((screen.getByLabelText(/Require Cloudflare's certificate/) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText("Only through Cloudflare"));
    expect(screen.queryByLabelText(/Require Cloudflare's certificate/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveOpts).toHaveBeenCalledWith("a1", expect.objectContaining({ ipAllowlist: [], cloudflareAop: false })));
  });

  it("offers the owner's own certificate only with Authenticated Origin Pulls on, and saves it", async () => {
    const saveOpts = vi.spyOn(api, "setAppDomainOptions").mockResolvedValue({} as never);
    wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} />);
    expect(screen.queryByLabelText(/Your own origin certificate/)).toBeNull();
    fireEvent.click(screen.getByLabelText(/Require Cloudflare's certificate/));
    fireEvent.change(screen.getByLabelText(/Your own origin certificate/), { target: { value: "  -----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----\n" } });
    expect(screen.getByText(/never the private key/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveOpts).toHaveBeenCalledWith("a1", expect.objectContaining({ cloudflareAop: true, cloudflareAopCa: "-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----" })));
  });

  it("does not send the certificate while Authenticated Origin Pulls is off", async () => {
    const saveOpts = vi.spyOn(api, "setAppDomainOptions").mockResolvedValue({} as never);
    wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} cloudflareAopCa="PEM" />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveOpts).toHaveBeenCalled());
    expect(saveOpts.mock.calls[0][1]).not.toHaveProperty("cloudflareAopCa");
  });

  it("says when the running app does not ask for the certificate it is set to ask for yet, with one Apply now button", async () => {
    const deploy = vi.spyOn(api, "deployApp").mockResolvedValue({} as never);
    const { unmount } = wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} cloudflareAop originPull={{ pending: true, sharedHost: { apps: [], others: 0 } }} />);
    expect(screen.getByRole("status").textContent).toMatch(/certificate setting is not in the running app yet/);
    fireEvent.click(screen.getByRole("button", { name: "Apply now" }));
    await waitFor(() => expect(deploy).toHaveBeenCalledWith("a1"));
    unmount();
    // both waiting for the same deploy: one button, not two
    const both = wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} cloudflareAop originLockOutdated originPull={{ pending: true, sharedHost: { apps: [], others: 0 } }} />);
    expect(screen.getAllByRole("button", { name: "Apply now" })).toHaveLength(1);
    both.unmount();
    // turned off with the lock: the running app still refuses everyone else until a deploy
    wrap(<DomainOptionsCard {...props} ipAllowlist={[]} originPull={{ pending: true, sharedHost: { apps: [], others: 0 } }} />);
    expect(screen.getByRole("button", { name: "Apply now" })).toBeTruthy();
  });

  it("warns that the certificate is not checked while another app answers on the same host without it", () => {
    const { unmount } = wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} cloudflareAop originPull={{ pending: false, sharedHost: { apps: ["api", "docs"], others: 1 } }} />);
    const alert = screen.getByRole("alert").textContent ?? "";
    expect(alert).toMatch(/not checked/);
    expect(alert).toContain("api, docs");
    expect(alert).toMatch(/no access to: 1/);
    unmount();
    wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} cloudflareAop originPull={{ pending: false, sharedHost: { apps: [], others: 0 } }} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("offers no Apply now button when the lock is current", () => {
    wrap(<DomainOptionsCard {...props} ipAllowlist={["cloudflare"]} />);
    expect(screen.queryByRole("button", { name: "Apply now" })).toBeNull();
  });
});
