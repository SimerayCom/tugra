import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { Project } from "../lib/types";
import { VariableScopeSelect } from "./variable-scope-select";

const project = (id: string, teamId: string, envs: string[]) => ({ id, teamId, name: id, environments: envs.map((e) => ({ id: e, name: e })) }) as unknown as Project;

afterEach(() => vi.restoreAllMocks());

describe("VariableScopeSelect", () => {
  it("offers the team's own projects and environments and reports one id at a time", async () => {
    vi.spyOn(api, "listProjects").mockResolvedValue([project("shop", "t1", ["prod", "staging"]), project("other", "t2", ["x"])]);
    const onChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <VariableScopeSelect teamId="t1" value={{}} onChange={onChange} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole("option", { name: "shop / staging" });
    expect(screen.queryByRole("option", { name: /other/ })).toBeNull();
    const select = screen.getByRole("combobox", { name: "Applies to" });
    fireEvent.change(select, { target: { value: "p:shop" } });
    fireEvent.change(select, { target: { value: "e:staging" } });
    fireEvent.change(select, { target: { value: "" } });
    expect(onChange.mock.calls.map((c) => c[0])).toEqual([{ projectId: "shop" }, { environmentId: "staging" }, {}]);
  });
});
