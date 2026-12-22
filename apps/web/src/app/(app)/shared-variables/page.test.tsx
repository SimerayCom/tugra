import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../../i18n/provider";
import { ConfirmProvider } from "../../../components/confirm";
import { ToastProvider } from "../../../components/toast";
import { api } from "../../../lib/api";
import SharedVariablesPage from "./page";

afterEach(() => vi.restoreAllMocks());

describe("SharedVariablesPage", () => {
  it("clears a typed secret and hides values again when the scope changes", async () => {
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Team", role: "OWNER" }] as never);
    vi.spyOn(api, "listProjects").mockResolvedValue([{ id: "shop", teamId: "t1", name: "shop", environments: [{ id: "prod", name: "prod" }] }] as never);
    const list = vi.spyOn(api, "listSharedVars").mockResolvedValue([]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <ToastProvider>
            <ConfirmProvider>
              <SharedVariablesPage />
            </ConfirmProvider>
          </ToastProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole("option", { name: "shop / prod" });
    const value = (await screen.findByLabelText("value")) as HTMLInputElement;
    fireEvent.change(value, { target: { value: "s3cret" } });
    fireEvent.click(screen.getByRole("button", { name: "Show values" }));
    expect(value.type).toBe("text");
    fireEvent.change(screen.getByRole("combobox", { name: "Applies to" }), { target: { value: "e:prod" } });
    expect(value.value).toBe("");
    expect(value.type).toBe("password");
    await waitFor(() => expect(list).toHaveBeenLastCalledWith("t1", { environmentId: "prod" }));
  });
});
