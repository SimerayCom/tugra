import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { subscribeToast } from "../../../lib/toast-bus";
import type { PublicUser } from "../../../lib/types";

// Owner flag is mutable per test; useAuth/confirm/navigation are replaced so the card renders standalone.
const h = vi.hoisted(() => ({ user: { isInstanceOwner: false } as Partial<PublicUser> }));
vi.mock("../../../lib/auth", () => ({ useAuth: () => ({ user: h.user }) }));
vi.mock("../../../components/confirm", () => ({ useConfirm: () => vi.fn().mockResolvedValue(true) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { ApiTokensCard } from "./api-tokens-card";

let qc: QueryClient;
const wrap = () =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ApiTokensCard />
      </I18nProvider>
    </QueryClientProvider>,
  );

const openForm = () => {
  fireEvent.click(screen.getByRole("button", { name: "Create token" }));
  fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
};
/** The switch above the scopes is no scope. */
const scopeBoxes = () => screen.getAllByRole("checkbox");

describe("ApiTokensCard scope selector", () => {
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    h.user = { isInstanceOwner: false };
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listTeams").mockResolvedValue([]);
    vi.spyOn(api, "listApiTokens").mockResolvedValue([]);
    vi.spyOn(api, "createApiToken").mockResolvedValue({
      token: "tugra_pat_new",
      view: { id: "t1", name: "x", prefix: "tugra_pat_", scopes: ["read"], expiresAt: null, lastUsedAt: null, createdAt: "" },
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("hides owner-only scopes (admin, read:secrets) for a non-owner", () => {
    wrap();
    openForm();
    expect(screen.getByText("Read")).toBeTruthy();
    expect(screen.getByText("Write")).toBeTruthy();
    expect(screen.getByText("Deploy")).toBeTruthy();
    expect(screen.queryByText("Admin")).toBeNull();
    expect(screen.queryByText("Read secrets")).toBeNull();
    // read/write/deploy and masked logs are offered
    expect(screen.getByText("Read logs")).toBeTruthy();
    expect(screen.getByText("Read an app's logs with its secret values hidden.")).toBeTruthy();
    // and the delete scope (T184): not owner-only, a narrower grant than admin
    expect(screen.getByText("Delete")).toBeTruthy();
    expect(screen.getByText("Run tests")).toBeTruthy();
    expect(scopeBoxes()).toHaveLength(6);
  });

  it("shows all eight scopes for the instance owner", () => {
    h.user = { isInstanceOwner: true };
    wrap();
    openForm();
    expect(screen.getByText("Admin")).toBeTruthy();
    expect(screen.getByText("Read secrets")).toBeTruthy();
    expect(scopeBoxes()).toHaveLength(8);
  });

  it("keeps the read scope locked (checked + disabled)", () => {
    wrap();
    openForm();
    const read = scopeBoxes()[0] as HTMLInputElement;
    expect(read.checked).toBe(true);
    expect(read.disabled).toBe(true);
  });

  it("submits the ticked scopes (read baseline + deploy) to createApiToken", async () => {
    wrap();
    openForm();
    const boxes = scopeBoxes(); // [read, write, deploy]
    fireEvent.click(boxes[2]); // tick deploy
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "ci-deploy" } });
    fireEvent.change(screen.getByLabelText("Expires"), { target: { value: "never" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    await waitFor(() => expect(api.createApiToken).toHaveBeenCalledWith("ci-deploy", ["read", "deploy"]));
  });

  it("defaults to a read-only token expiring in 90 days when nothing else is chosen", async () => {
    wrap();
    openForm();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "readonly" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    await waitFor(() => expect(api.createApiToken).toHaveBeenCalledWith("readonly", ["read"], 90));
  });
});

describe("ApiTokensCard expiry, rename and rotate", () => {
  const day = 86_400_000;
  const tok = (id: string, name: string, expiresInMs: number | null) => ({
    id, name, prefix: "tugra_pat_", scopes: ["read" as const], expiresAt: expiresInMs === null ? null : new Date(Date.now() + expiresInMs).toISOString(), lastUsedAt: null, createdAt: "2026-01-01T00:00:00Z",
  });
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    h.user = { isInstanceOwner: false };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("shows an amber 'N days left' badge at <=14 days, a plain date beyond, 'Expired' when past, and nothing alarming without expiry", async () => {
    vi.spyOn(api, "listApiTokens").mockResolvedValue([tok("a", "soon", 3 * day - 1000), tok("b", "later", 60 * day), tok("c", "dead", -day), tok("d", "forever", null), tok("e", "tomorrow", day / 2)]);
    wrap();
    expect(await screen.findByText("3 days left")).toBeTruthy();
    expect(screen.getByText("1 day left")).toBeTruthy();
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(screen.getByText("no expiry")).toBeTruthy();
    expect(screen.getByText(/^expires /)).toBeTruthy();
    expect(screen.queryByText("60 days left")).toBeNull();
  });

  it("does not offer Rotate on an expired token (the hub refuses it)", async () => {
    vi.spyOn(api, "listApiTokens").mockResolvedValue([tok("c", "dead", -day), tok("a", "alive", 30 * day)]);
    wrap();
    await screen.findByText("dead");
    expect(screen.queryByRole("button", { name: "Rotate token dead" })).toBeNull();
    expect(screen.getByRole("button", { name: "Rotate token alive" })).toBeTruthy();
  });

  it("renews an expired token with a new expiry and shows the new secret", async () => {
    vi.spyOn(api, "listApiTokens").mockResolvedValue([tok("c", "dead", -day), tok("s", "soon", 3 * day), tok("a", "alive", 60 * day)]);
    const rotate = vi.spyOn(api, "rotateApiToken").mockResolvedValue({ token: "tugra_pat_renewed", view: tok("c", "dead", 30 * day) });
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Renew token dead" }));
    expect(screen.getByRole("button", { name: "Renew token soon" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Renew token alive" })).toBeNull();
    fireEvent.change(screen.getByLabelText("New expiry"), { target: { value: "30" } });
    fireEvent.submit(screen.getByRole("form", { name: "Renew token dead" }));
    await waitFor(() => expect(rotate).toHaveBeenCalledWith("c", 30));
    expect(await screen.findByText("tugra_pat_renewed")).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Renew token dead" })).toBeNull();
  });

  it("takes a scope away from a token, and offers it only where there is one to take", async () => {
    vi.spyOn(api, "listApiTokens").mockResolvedValue([{ ...tok("a", "ci", null), scopes: ["read", "write", "deploy"] }, { ...tok("b", "viewer", null), scopes: ["read"] }]);
    const narrow = vi.spyOn(api, "narrowApiToken").mockResolvedValue({ ...tok("a", "ci", null), scopes: ["read", "deploy"] });
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Reduce access of token ci" }));
    expect(screen.queryByRole("button", { name: "Reduce access of token viewer" })).toBeNull();
    const save = screen.getByRole("button", { name: "Save the reduced access" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // nothing taken away yet
    expect((screen.getByRole("checkbox", { name: "Read" }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Write" }));
    fireEvent.submit(save.closest("form")!);
    await waitFor(() => expect(narrow).toHaveBeenCalledWith("a", ["read", "deploy"]));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save the reduced access" })).toBeNull());
  });

  it("renames inline via PATCH and refreshes the list", async () => {
    const list = vi.spyOn(api, "listApiTokens").mockResolvedValue([tok("a", "ci-old", null)]);
    const rename = vi.spyOn(api, "renameApiToken").mockResolvedValue(tok("a", "ci-new", null));
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Rename token ci-old" }));
    const input = screen.getByLabelText("New token name");
    fireEvent.change(input, { target: { value: "  ci-new " } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(rename).toHaveBeenCalledWith("a", "ci-new"));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1));
  });

  it("rotates after confirmation and shows the new secret once", async () => {
    vi.spyOn(api, "listApiTokens").mockResolvedValue([tok("a", "ci", null)]);
    const rotate = vi.spyOn(api, "rotateApiToken").mockResolvedValue({ token: "tugra_pat_rotated", view: tok("a", "ci", null) });
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: "Rotate token ci" }));
    await waitFor(() => expect(rotate).toHaveBeenCalledWith("a"));
    expect(await screen.findByText("tugra_pat_rotated")).toBeTruthy();
    expect(screen.getByText("This is the only time it's shown.")).toBeTruthy();
  });

  it("offers 30 / 90 / 365 days or never, and omits the expiry for never", async () => {
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listTeams").mockResolvedValue([]);
    vi.spyOn(api, "listApiTokens").mockResolvedValue([]);
    const create = vi.spyOn(api, "createApiToken").mockResolvedValue({ token: "t", view: tok("n", "x", null) });
    wrap();
    openForm();
    const sel = screen.getByLabelText("Expires") as HTMLSelectElement;
    expect([...sel.options].map((o) => o.value).sort()).toEqual(["30", "365", "90", "never"]);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "ci" } });
    fireEvent.change(sel, { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith("ci", ["read"], 30));
    fireEvent.click(await screen.findByRole("button", { name: "I saved it" })); // saved? not copied -> confirm mocked true
    openForm();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "forever" } });
    fireEvent.change(screen.getByLabelText("Expires"), { target: { value: "never" } });
    expect(screen.getByRole("note").textContent).toMatch(/never expires/);
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    await waitFor(() => expect(create).toHaveBeenLastCalledWith("forever", ["read"]));
  });
});

describe("ApiTokensCard revoke feedback", () => {
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    h.user = { isInstanceOwner: false };
    vi.spyOn(api, "listApiTokens").mockResolvedValue([{ id: "t1", name: "CI token", prefix: "tugra_pat_", scopes: ["read"], expiresAt: null, lastUsedAt: null, createdAt: "2026-11-15T00:00:00Z" }] as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("names the token in the toast after a confirmed revoke", async () => {
    vi.spyOn(api, "deleteApiToken").mockResolvedValue({ ok: true } as never);
    const toasts: string[] = [];
    const off = subscribeToast((x) => toasts.push(x.message));
    wrap();
    await screen.findByText("CI token");
    fireEvent.click(screen.getByRole("button", { name: /^(Revoke|Delete)$/ }));
    await waitFor(() => expect(toasts).toContain("CI token revoked"));
    off();
  });
});
