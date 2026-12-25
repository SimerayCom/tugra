import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { DESTS, paletteDests } from "../components/shell";
import { api } from "../lib/api";
import { useTestRunsVisible } from "./useTestRunsVisible";

vi.mock("../lib/auth", () => ({ useAuth: () => ({ user: { id: "u1" } }) }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

it("the menu entry is there only where test runs are turned on", async () => {
  const list = vi.spyOn(api, "listTestRuns").mockResolvedValue({ enabled: true, runs: [], nextCursor: null });
  const on = renderHook(() => useTestRunsVisible(), { wrapper });
  expect(on.result.current).toBe(false); // until the answer is in
  await waitFor(() => expect(on.result.current).toBe(true));
  list.mockResolvedValue({ enabled: false, runs: [], nextCursor: null });
  const off = renderHook(() => useTestRunsVisible(), { wrapper });
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(off.result.current).toBe(false);
  const has = (shown: boolean) => paletteDests(DESTS, false, true, shown).some((d) => d.href === "/test-runs");
  expect([has(true), has(false)]).toEqual([true, false]);
});
