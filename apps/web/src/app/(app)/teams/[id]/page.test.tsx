import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { ConfirmProvider } from "../../../../components/confirm";
import { api } from "../../../../lib/api";
import type { Team, TeamMember } from "../../../../lib/types";

const nav = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "t1" }), useRouter: () => ({ push: vi.fn(), replace: nav.replace }), usePathname: () => "/teams/t1" }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("../../../../components/toast", () => ({ useToast: () => vi.fn() }));
vi.mock("../../../../lib/auth", () => ({ useAuth: () => ({ user: { isInstanceOwner: true } }) }));

import TeamDetailPage from "./page";

vi.setConfig({ testTimeout: 20_000 }); // the first render of the full page is slow on a cold transform

afterEach(() => { cleanup(); vi.restoreAllMocks(); nav.replace.mockClear(); localStorage.clear(); });

const team = (over: Partial<Team> = {}): Team => ({ id: "t1", name: "Acme", role: "OWNER", memberCount: 1, iconUpdatedAt: null, color: null, ...over });

function setup(initial: Team, members: TeamMember[] = []) {
  let current = initial;
  const getTeam = vi.spyOn(api, "getTeam").mockImplementation(async () => current);
  vi.spyOn(api, "listTeamMembers").mockResolvedValue(members);
  vi.spyOn(api, "listTeamRoles").mockResolvedValue([]);
  vi.spyOn(api, "listProjects").mockResolvedValue([]);
  vi.spyOn(api, "listTeamInvitations").mockResolvedValue([]);
  vi.spyOn(api, "getInstanceStatus").mockResolvedValue({ mailConfigured: false } as Awaited<ReturnType<typeof api.getInstanceStatus>>);
  const rename = vi.spyOn(api, "renameTeam").mockImplementation(async (_id, name) => { current = { ...current, name }; return { ok: true }; });
  const del = vi.spyOn(api, "deleteTeam").mockResolvedValue({ ok: true });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}><I18nProvider><ConfirmProvider><TeamDetailPage /></ConfirmProvider></I18nProvider></QueryClientProvider>,
  );
  return { getTeam, rename, del };
}

describe("team detail page", () => {
  beforeEach(() => { localStorage.clear(); });

  it("shows the new name straight after a rename (no hard refresh)", async () => {
    const { rename, getTeam } = setup(team());
    await screen.findByRole("heading", { level: 1, name: "Acme" });
    const input = screen.getByLabelText("Rename");
    fireEvent.change(input, { target: { value: "Globex" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(rename).toHaveBeenCalledWith("t1", "Globex"));
    await screen.findByRole("heading", { level: 1, name: "Globex" });
    expect(getTeam.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps Delete team out of the header and in a Danger zone at the bottom", async () => {
    setup(team());
    const zone = await screen.findByRole("region", { name: "Danger zone" });
    const buttons = screen.getAllByRole("button", { name: "Delete team" });
    expect(buttons).toHaveLength(1);
    expect(zone.contains(buttons[0])).toBe(true);
    // Nothing destructive sits in the page header block.
    const header = screen.getByRole("heading", { level: 1 }).parentElement!.parentElement!;
    expect(within(header).queryByRole("button", { name: "Delete team" })).toBeNull();
    // The danger zone is the last card on the page.
    const page = zone.closest("[style*='padding']")!.parentElement!;
    expect(page.lastElementChild!.contains(zone)).toBe(true);
  });

  it("requires typing the team name before the deletion goes through", async () => {
    const { del } = setup(team());
    fireEvent.click(await screen.findByRole("button", { name: "Delete team" }));
    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", { name: "Confirm" }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Acme" } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(del).toHaveBeenCalledWith("t1"));
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/teams"));
  });

  it("shows no Danger zone to a non-owner", async () => {
    setup(team({ role: "ADMIN" }));
    await screen.findByRole("heading", { level: 1, name: "Acme" });
    expect(screen.queryByRole("region", { name: "Danger zone" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete team" })).toBeNull();
  });

  it("shows one dismissible email banner, and no per-section repeat in the invite card", async () => {
    setup(team());
    await screen.findByRole("heading", { level: 1, name: "Acme" });
    const banner = await screen.findByRole("status");
    expect(banner.textContent).toContain("Email isn't set up");
    expect(screen.getAllByText(/Email isn't set up/)).toHaveLength(1);
    fireEvent.click(within(banner).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/Email isn't set up/)).toBeNull();
  });

  it("invites a Client with the portal access chosen in the role picker", async () => {
    setup(team());
    const invite = vi.spyOn(api, "inviteTeamMember").mockResolvedValue({ id: "i1", email: "c@example.com", role: "VIEWER", clientAccess: "deploy", token: "tok", expiresAt: "2030-01-01T00:00:00.000Z" });
    await screen.findByRole("heading", { level: 1, name: "Acme" });
    fireEvent.change(screen.getByLabelText("Member email"), { target: { value: "c@example.com" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Invite" }), { target: { value: "CLIENT_DEPLOY" } });
    expect(screen.getByText("A client only sees this team's apps, uptime and backups.")).toBeTruthy();
    fireEvent.submit(screen.getByLabelText("Member email").closest("form")!);
    await waitFor(() => expect(invite).toHaveBeenCalledWith("t1", "c@example.com", "VIEWER", "deploy"));
  });

  it("makes an existing member a Client through the preset role", async () => {
    setup(team(), [
      { userId: "u1", email: "o@example.com", name: null, role: "OWNER", teamRoleId: null, roleName: null, restrictedAccess: false, accessedProjects: [] },
      { userId: "u2", email: "v@example.com", name: null, role: "VIEWER", teamRoleId: null, roleName: null, restrictedAccess: false, accessedProjects: [] },
    ]);
    const ensure = vi.spyOn(api, "ensureClientRole").mockResolvedValue({ id: "r1", name: "Client", permissions: [], portal: true });
    const assign = vi.spyOn(api, "setTeamMemberRole").mockResolvedValue({ ok: true });
    fireEvent.change(await screen.findByRole("combobox", { name: "v@example.com" }), { target: { value: "client:view" } });
    await waitFor(() => expect(ensure).toHaveBeenCalledWith("t1", "view"));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("t1", "u2", { teamRoleId: "r1" }));
  });

  it("creates a role limited to projects, which can only be given what works inside one", async () => {
    setup(team());
    const create = vi.spyOn(api, "createTeamRole").mockResolvedValue({ id: "r1", name: "Deployer", permissions: ["apps:deploy"], projectScoped: true });
    fireEvent.change(await screen.findByLabelText("Role name"), { target: { value: "Deployer" } });
    fireEvent.click(screen.getByLabelText("Manage servers"));
    fireEvent.click(screen.getByLabelText("Deploy apps"));
    fireEvent.click(screen.getByRole("switch", { name: "Only in chosen projects" }));
    expect(screen.queryByLabelText("Manage servers")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add role" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith("t1", { name: "Deployer", permissions: ["apps:deploy"], projectScoped: true }));
  });

  it("gives a member of such a role projects, with no team-wide choice", async () => {
    setup(team(), [
      { userId: "u1", email: "o@example.com", name: null, role: "OWNER", teamRoleId: null, roleName: null, restrictedAccess: false, accessedProjects: [] },
      { userId: "u2", email: "v@example.com", name: null, role: "VIEWER", teamRoleId: "r1", roleName: "Deployer", projectScoped: true, restrictedAccess: true, accessedProjects: [] },
    ]);
    vi.spyOn(api, "listProjects").mockResolvedValue([{ id: "p1", teamId: "t1", name: "Shop" }] as Awaited<ReturnType<typeof api.listProjects>>);
    const save = vi.spyOn(api, "setTeamMemberAccess").mockResolvedValue({ ok: true } as Awaited<ReturnType<typeof api.setTeamMemberAccess>>);
    fireEvent.click(await screen.findByLabelText("Shop"));
    expect(screen.queryByLabelText("Restrict access to specific projects")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save access" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith("t1", "u2", { restrictedAccess: true, accessedProjects: ["p1"] }));
  });

  it("while a role change runs the select keeps the picked role, is locked, and a status line says what is happening", async () => {
    setup(team(), [
      { userId: "u1", email: "o@example.com", name: null, role: "OWNER", teamRoleId: null, roleName: null, restrictedAccess: false, accessedProjects: [] },
      { userId: "u2", email: "v@example.com", name: null, role: "VIEWER", teamRoleId: null, roleName: null, restrictedAccess: false, accessedProjects: [] },
    ]);
    let finish: (v: { ok: true }) => void = () => undefined;
    const assign = vi.spyOn(api, "setTeamMemberRole").mockImplementation(() => new Promise((r) => { finish = r; }));
    const select = (await screen.findByRole("combobox", { name: "v@example.com" })) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "ADMIN" } });
    await screen.findByText("Changing the role…");
    expect(assign).toHaveBeenCalledWith("t1", "u2", { role: "ADMIN" });
    const busy = screen.getByRole("combobox", { name: "v@example.com" }) as HTMLSelectElement;
    expect(busy.value).toBe("ADMIN");
    expect(busy.disabled).toBe(true);
    finish({ ok: true as const });
    await waitFor(() => expect(screen.queryByText("Changing the role…")).toBeNull());
  });
});
