"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useT } from "../i18n/provider";
import { api } from "../lib/api";
import { Field, Select } from "./form";
import { CheckInput } from "@/components/native-controls";

const NOTE = { fontSize: 12, color: "var(--c-tx3)", margin: "2px 0 0 24px" } as const;
type Server = "gitlab" | "gitea";

/** "Show deployments on commits and pull requests" in the webhooks card. Hidden for an app without a repository and for a preview. */
export function GitReport({ id, canWrite }: { id: string; canWrite: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const key = ["app", id, "git-report"];
  const { data: v } = useQuery({ queryKey: key, queryFn: () => api.getGitReport(id) });
  const save = useMutation({
    mutationFn: (input: { enabled: boolean; provider?: Server }) => api.setGitReport(id, input),
    onSuccess: (saved) => qc.setQueryData(key, saved),
    meta: { successMessage: t("apps.saved") },
  });
  if (!v || ((v.reason === "not_git" || v.reason === "preview") && !v.enabled)) return null;
  const locked = save.isPending || !canWrite;
  const ownServer = v.reason === "choose_provider" || v.provider !== null;
  const link = v.permissionsUrl?.startsWith("https://github.com/") ? v.permissionsUrl : null;
  return (
    <div style={{ marginTop: 12 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--c-tx2)" }}>
        <CheckInput checked={v.enabled} disabled={locked || (!v.available && !v.enabled)} onChange={(e) => save.mutate({ enabled: e.target.checked })} />
        {t("apps.gitReport")}
      </label>
      <p style={NOTE}>{t("apps.gitReportHint")}</p>
      {ownServer && (
        <div style={{ margin: "8px 0 0 24px", maxWidth: 320 }}>
          <Field label={t("apps.gitReportServer")} htmlFor="git-report-server" hint={v.reason === "choose_provider" ? t("apps.gitReportServerHint") : undefined}>
            {/* choosing is what was missing to turn it on */}
            <Select
              id="git-report-server"
              value={v.provider ?? ""}
              disabled={locked}
              placeholder={t("common.select")}
              onChange={(provider) => save.mutate({ enabled: v.enabled || v.reason === "choose_provider", provider: provider as Server })}
              options={[{ value: "gitlab", label: "GitLab" }, { value: "gitea", label: "Gitea / Forgejo" }]}
            />
          </Field>
        </div>
      )}
      {v.reason && v.reason !== "choose_provider" && <p role="status" style={{ ...NOTE, color: v.enabled ? "var(--c-am)" : "var(--c-tx3)" }}>{t(`apps.gitReportReason_${v.reason}`)}</p>}
      {v.enabled && !v.reason && v.problem && (
        <p role="status" style={{ ...NOTE, color: "var(--c-am)" }}>
          {t(`apps.gitReportProblem_${v.problem}`)}{" "}
          {link && (
            <a href={link} target="_blank" rel="noopener noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "inherit", textDecoration: "underline" }}>
              {t("apps.gitReportPermissionLink")}<ExternalLink size={11} aria-hidden />
            </a>
          )}
        </p>
      )}
    </div>
  );
}
