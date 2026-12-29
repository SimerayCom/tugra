import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../../i18n/provider";
import { ConfirmProvider } from "../../../components/confirm";
import { ToastProvider } from "../../../components/toast";
import { api } from "../../../lib/api";
import SharedVariablesPage from "./page";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function show() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <SharedVariablesPage />
          </ConfirmProvider>
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}
const variable = (o: object) => ({ id: "v", teamId: "t1", projectId: null, environmentId: null, key: "K", value: "v", writeOnly: false, valueChangedAt: null, lastReadAt: null, canWrite: true, createdAt: "2026-01-01T00:00:00Z", ...o });

describe("write-only shared variables", () => {
  const setup = (vars: object[]) => {
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Team", role: "OWNER" }] as never);
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listSharedVars").mockResolvedValue(vars as never);
    vi.spyOn(api, "getVariableRotation").mockResolvedValue({ items: [], unread: [] });
    return vi.spyOn(api, "setSharedVar").mockResolvedValue({} as never);
  };

  it("one is named without a value, also with the values shown", async () => {
    setup([variable({ id: "a", key: "HIDDEN", value: null, writeOnly: true }), variable({ id: "b", key: "OPEN", value: "readable" })]);
    show();
    await screen.findByText("HIDDEN");
    fireEvent.click(screen.getByRole("button", { name: "Show values" }));
    expect(screen.getByText("readable")).toBeTruthy();
    expect(screen.getByText("Write-only")).toBeTruthy();
  });

  it("sends the mark only when it is set, and never takes it from a variable that has it", async () => {
    const set = setup([variable({ key: "HIDDEN", value: null, writeOnly: true })]);
    show();
    await screen.findByText("HIDDEN");
    const box = () => screen.getByRole("checkbox") as HTMLInputElement;
    const type = (key: string) => {
      fireEvent.change(screen.getByLabelText("KEY"), { target: { value: key } });
      fireEvent.change(screen.getByLabelText("value"), { target: { value: "x" } });
    };
    type("NEW");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(set).toHaveBeenLastCalledWith("t1", "NEW", "x", {}, undefined));
    await waitFor(() => expect((screen.getByLabelText("KEY") as HTMLInputElement).value).toBe(""));
    type("HIDDEN");
    expect(box().checked).toBe(true);
    expect(box().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(set).toHaveBeenLastCalledWith("t1", "HIDDEN", "x", {}, true));
  });
});

describe("SharedVariablesPage", () => {
  it("clears a typed secret and hides values again when the scope changes", async () => {
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Team", role: "OWNER" }] as never);
    vi.spyOn(api, "listProjects").mockResolvedValue([{ id: "shop", teamId: "t1", name: "shop", environments: [{ id: "prod", name: "prod" }] }] as never);
    const list = vi.spyOn(api, "listSharedVars").mockResolvedValue([]);
    vi.spyOn(api, "getVariableRotation").mockResolvedValue({ items: [], unread: [] });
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
