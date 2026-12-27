"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { api } from "../lib/api";
import { relativeTime } from "../lib/fleet";
import { useT } from "../i18n/provider";
import { Btn } from "./ui";
import { CheckInput } from "@/components/native-controls";

const NOTE = { fontSize: 12, color: "var(--c-tx3)", margin: "2px 0 0 24px" } as const;
/** The states in which nothing moves until someone acts, shown in the warning colour. */
const STUCK = new Set(["failed", "none", "no_permission", "expired"]);

/** The App's permissions page out of a refused switch-on (409 github_app_no_checks_permission); undefined for any other failure. */
export function checksPermissionUrl(e: unknown): string | null | undefined {
  const err = e as { code?: string; data?: Record<string, unknown> } | null;
  if (err?.code !== "github_app_no_checks_permission") return undefined;
  const url = err.data?.permissionsUrl;
  return typeof url === "string" && url.startsWith("https://github.com/") ? url : null;
}

/** "Deploy only when the checks pass" in the webhooks card: the switch, and the push that is held now with why. Hidden for an app that cannot use it. */
export function DeployChecks({ id, canWrite, canDeploy, onDeploy }: { id: string; canWrite: boolean; canDeploy: boolean; onDeploy: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [refused, setRefused] = useState<string | null | undefined>(undefined);
  const q = useQuery({ queryKey: ["app", id, "deploy-checks"], queryFn: () => api.getDeployChecks(id), refetchInterval: (s) => (s.state.data?.held ? 10_000 : s.state.data?.enabled ? 30_000 : false) });
  const save = useMutation({
    mutationFn: (enabled: boolean) => api.setDeployChecks(id, enabled),
    onSuccess: (v) => { setRefused(undefined); qc.setQueryData(["app", id, "deploy-checks"], v); },
    onError: (e) => setRefused(checksPermissionUrl(e)),
    meta: { successMessage: t("apps.saved") },
  });
  const v = q.data;
  if (!v || (!v.available && !v.enabled)) return null;
  const held = v.held;
  return (
    <div style={{ marginTop: 12 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--c-tx2)" }}>
        <CheckInput checked={v.enabled} disabled={save.isPending || !canWrite} onChange={(e) => save.mutate(e.target.checked)} />
        {t("apps.deployChecks")}
      </label>
      <p style={NOTE}>{t("apps.deployChecksHint")}</p>
      {v.enabled && v.reason && <p role="status" style={{ ...NOTE, color: "var(--c-am)" }}>{t(`apps.deployChecksReason_${v.reason}`)}</p>}
      {refused !== undefined && (
        <p role="alert" style={{ ...NOTE, color: "var(--c-am)" }}>
          {t("apps.deployChecksPermission")}{" "}
          {refused && (
            <a href={refused} target="_blank" rel="noopener noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "inherit", textDecoration: "underline" }}>
              {t("apps.deployChecksPermissionLink")}<ExternalLink size={11} aria-hidden />
            </a>
          )}
        </p>
      )}
      {held && (
        <div role="status" style={{ margin: "8px 0 0 24px", padding: "8px 10px", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", background: "var(--c-el)", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 200 }}>
            <div style={{ fontSize: 13, color: STUCK.has(held.state) ? "var(--c-am)" : "var(--c-tx)" }}>{t(`apps.deployChecksState_${held.state}`)}</div>
            <div style={{ fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" }}>
              <code>{held.commit.slice(0, 7)}</code>
              {held.message ? ` ${held.message}` : ""} · {relativeTime(held.since, t)}
            </div>
            {held.detail && <div style={{ fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" }}>{t("apps.deployChecksNames", { names: held.detail })}</div>}
          </div>
          {canDeploy && <Btn variant="ghost" onClick={onDeploy}>{t("apps.deployChecksDeployNow")}</Btn>}
        </div>
      )}
    </div>
  );
}
