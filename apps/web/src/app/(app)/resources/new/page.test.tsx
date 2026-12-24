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
