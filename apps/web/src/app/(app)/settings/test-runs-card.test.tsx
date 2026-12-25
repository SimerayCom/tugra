import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import type { PublicUser } from "../../../lib/types";

const h = vi.hoisted(() => ({ user: { isInstanceOwner: true } as Partial<PublicUser>, toast: vi.fn() }));
vi.mock("../../../lib/auth", () => ({ useAuth: () => ({ user: h.user }) }));
vi.mock("../../../components/toast", () => ({ useToast: () => h.toast }));

import { TestRunsCard } from "./test-runs-card";

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <I18nProvider>
        <TestRunsCard />
      </I18nProvider>
    </QueryClientProvider>,
  );
beforeEach(() => {
  h.user = { isInstanceOwner: true };
  h.toast.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("is the hub owner's alone", () => {
  h.user = { isInstanceOwner: false };
  const get = vi.spyOn(api, "getTestEngine");
  show();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it("is off until it is switched on, and stays as it was when the hub refuses", async () => {
  vi.spyOn(api, "getTestEngine").mockResolvedValue({ enabled: false });
  const set = vi.spyOn(api, "setTestEngine").mockRejectedValueOnce(new Error("no")).mockResolvedValue({ enabled: true });
  show();
  const box = () => screen.getByRole("checkbox") as HTMLInputElement;
  await waitFor(() => expect(box().disabled).toBe(false));
  expect(box().checked).toBe(false);
  fireEvent.click(box());
  await waitFor(() => expect(h.toast).toHaveBeenCalledWith("no", "error"));
  expect(box().checked).toBe(false);
  fireEvent.click(box());
  await waitFor(() => expect(box().checked).toBe(true));
  expect(set).toHaveBeenCalledWith(true);
});
