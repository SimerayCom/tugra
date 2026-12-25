"use client";

import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";

/** Whether "Test runs" belongs in the sidebar and ⌘K: only where the instance owner turned them on. False until the answer is in. */
export function useTestRunsVisible(): boolean {
  const { user } = useAuth();
  const { data } = useQuery({ queryKey: ["test-runs", "enabled"], queryFn: async () => (await api.listTestRuns({ limit: 1 })).enabled, enabled: !!user, staleTime: 5 * 60_000, retry: false });
  return data === true;
}
