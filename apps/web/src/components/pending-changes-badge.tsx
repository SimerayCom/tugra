"use client";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { Badge } from "./ui";

/**
 * "Not deployed yet" on a running app whose settings differ from what its serving deployment runs (the hub renders the spec a deploy would
 * dispatch and compares it with the one recorded at that deploy). Nothing is shown when they are the same or when it cannot be told.
 */
export function PendingChangesBadge({ id, running }: { id: string; running: boolean }) {
  const t = useT();
  const { data } = useQuery({
    // under the app's own key: every save that refreshes the app refreshes this too
    queryKey: ["app", id, "pending-changes"],
    queryFn: () => api.getAppPendingChanges(id),
    enabled: running,
    staleTime: 30_000,
  });
  if (!running || data?.state !== "changed") return null;
  return (
    <span data-testid="pending-changes" title={t("apps.pendingChangesHint")}>
      <Badge tone="warn">{t("apps.pendingChanges")}</Badge>
    </span>
  );
}
