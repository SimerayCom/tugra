import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { api } from "../../../../lib/api";
import NewResourcePage from "./page";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams("project=p1&server=s1") }));
vi.mock("../../../../components/team-scope", () => ({ useTeamScope: () => ({ teamId: null }) }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("new resource: a Dockerfile without Git", () => {
  it("creates a Git-kind app with the pasted text and no repository fields", async () => {
    vi.spyOn(api, "listProjects").mockResolvedValue([{ id: "p1", name: "P", teamId: "t1", environments: [{ id: "e1", name: "production" }] }] as never);
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "T" }] as never);
    vi.spyOn(api, "listServers").mockResolvedValue([{ id: "s1", name: "S", teamId: "t1", status: "ONLINE" }] as never);
    vi.spyOn(api, "listTemplates").mockResolvedValue([] as never);
    vi.spyOn(api, "listGitSources").mockResolvedValue([] as never);
    const create = vi.spyOn(api, "createApp").mockResolvedValue({ id: "a1" } as never);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider><NewResourcePage /></I18nProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByText("Dockerfile without Git"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "df" } });
    const submit = () => screen.getByRole("button", { name: /Create/ }) as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    expect(screen.queryByText("Branch")).toBeNull();
    fireEvent.change(screen.getByLabelText("Dockerfile"), { target: { value: "FROM alpine\n" } });
    await waitFor(() => expect(submit().disabled).toBe(false));
    fireEvent.click(submit());
    await waitFor(() => expect(create).toHaveBeenCalled());
    const body = create.mock.calls[0][0];
    expect(body).toMatchObject({ source: "GIT", inlineDockerfile: "FROM alpine\n" });
    expect(body.gitUrl).toBeUndefined();
    expect(body.gitBranch).toBeUndefined();
    expect(body.buildType).toBeUndefined();
  });
});

describe("new resource: a database's password from a secret store", () => {
  const store = (over: object = {}) => ({ id: "sp1", name: "prod-vault", teamId: "t1", kind: "vault", address: "https://vault.x", lastVerifiedAt: null, refCount: 0, createdAt: "", canWrite: true, ...over });
  const open = async (edition: string, stores: object[]) => {
    vi.spyOn(api, "listProjects").mockResolvedValue([{ id: "p1", name: "P", teamId: "t1", environments: [{ id: "e1", name: "production" }] }] as never);
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "T" }] as never);
    vi.spyOn(api, "listServers").mockResolvedValue([{ id: "s1", name: "S", teamId: "t1", status: "ONLINE" }] as never);
    vi.spyOn(api, "listTemplates").mockResolvedValue([] as never);
    vi.spyOn(api, "listGitSources").mockResolvedValue([] as never);
    vi.spyOn(api, "getInstanceStatus").mockResolvedValue({ edition } as never);
    const list = vi.spyOn(api, "listSecretProviders").mockResolvedValue(stores as never);
    vi.spyOn(api, "provisionDatabase").mockResolvedValue({} as never);
    const create = vi.spyOn(api, "createDatabase").mockResolvedValue({ id: "d1" } as never);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider><NewResourcePage /></I18nProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByText("PostgreSQL"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "orders" } });
    return { create, list };
  };
  const submit = () => screen.getByRole("button", { name: /Create/ }) as HTMLButtonElement;

  it("sends the store and the location, and only once a location is entered", async () => {
    const { create } = await open("pro", [store()]);
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "sp1" } });
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Location in the store"), { target: { value: "secret/orders" } });
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Location in the store"), { target: { value: " secret/orders#DB_PASSWORD " } });
    await waitFor(() => expect(submit().disabled).toBe(false));
    fireEvent.click(submit());
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].passwordFrom).toEqual({ providerId: "sp1", remoteKey: "secret/orders#DB_PASSWORD" });
  });

  it("generates one unless a store is picked", async () => {
    const { create } = await open("pro", [store()]);
    await screen.findByLabelText("Password");
    fireEvent.click(submit());
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].passwordFrom).toBeUndefined();
  });

  it("offers nothing when no store of this team can be used, or without Pro", async () => {
    const { list } = await open("pro", [store({ canWrite: false }), store({ id: "sp2", teamId: "t2" })]);
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(screen.queryByLabelText("Password")).toBeNull();
    cleanup();
    vi.restoreAllMocks();
    const community = await open("community", [store()]);
    expect(community.list).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });
});
