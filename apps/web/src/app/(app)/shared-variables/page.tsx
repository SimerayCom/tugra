"use client";

import { TeamPicker } from "../../../components/team-picker";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Variable } from "lucide-react";
import { api } from "../../../lib/api";
import { useT } from "../../../i18n/provider";
import { useToast } from "../../../components/toast";
import { ActivitySpinner, Btn, Card, EmptyState, Spinner } from "../../../components/ui";
import { ErrorState } from "../../../components/error-state";
import { useConfirm } from "../../../components/confirm";
import { VariableScopeSelect } from "../../../components/variable-scope-select";
import type { VariableScope } from "../../../lib/types";

const field: React.CSSProperties = {
  padding: "8px 10px",
  background: "var(--c-el)",
  border: "1px solid var(--c-bd)",
  borderRadius: "var(--r1)",
  color: "var(--c-tx)",
  fontSize: 13,
  fontFamily: "inherit",
};

export default function SharedVariablesPage() {
  const t = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const [teamId, setTeamId] = useState("");
  const activeTeam = teamId || teams[0]?.id || "";
  const canWrite = teams.some((tm) => tm.id === activeTeam && tm.role !== "VIEWER");

  const [scope, setScope] = useState<VariableScope>({});
  const varsKey = ["sharedVars", activeTeam, scope];

  const { data: vars = [], isLoading, isError, refetch } = useQuery({
    queryKey: varsKey,
    queryFn: () => api.listSharedVars(activeTeam, scope),
    enabled: !!activeTeam,
  });

  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [reveal, setReveal] = useState(false);

  const invalidate = () => qc.invalidateQueries({ queryKey: varsKey });
  const save = useMutation({
    mutationFn: () => api.setSharedVar(activeTeam, key, value, scope),
    onSuccess: () => { setKey(""); setValue(""); invalidate(); },
  });
  const del = useMutation({
    mutationFn: (id: string) => api.deleteSharedVar(id),
    onSuccess: (_r, id) => { invalidate(); toast(t("common.deletedNamed", { name: vars.find((v) => v.id === id)?.key ?? "" }), "success"); },
  });

  /** Another team or scope starts clean: a secret typed for one must not be saved to another, nor its revealed values stay on screen. */
  const switchTo = (next: VariableScope, team = teamId) => {
    setTeamId(team);
    setScope(next);
    setKey("");
    setValue("");
    setReveal(false);
    save.reset();
  };

  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 720 }}>
      <h1 style={{ fontSize: 22, fontWeight: 700, margin: "0 0 4px" }}>{t("shared.title")}</h1>
      <p style={{ color: "var(--c-tx3)", fontSize: 14, margin: "0 0 22px" }}>{t("shared.subtitle")}</p>

      <Card style={{ padding: 16, marginBottom: 20 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
          <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("shared.team")}</span>
          <TeamPicker value={activeTeam} onChange={(id) => switchTo({}, id)} teams={teams} ariaLabel={t("shared.team")} style={{ width: "auto", minWidth: 160 }} />
          <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("shared.scope")}</span>
          <VariableScopeSelect teamId={activeTeam} value={scope} onChange={(next) => switchTo(next)} style={{ width: "auto", minWidth: 160, maxWidth: "100%" }} />
          <div style={{ flex: 1 }} />
          <button onClick={() => setReveal((v) => !v)} style={{ ...field, cursor: "pointer", border: "none", background: "transparent", color: "var(--c-tx3)" }}>
            {reveal ? t("shared.hide") : t("shared.reveal")}
          </button>
        </div>
        {canWrite && (
          <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <input style={{ ...field, flex: "1 1 180px", minWidth: 0 }} placeholder={t("shared.key")} aria-label={t("shared.key")} value={key} onChange={(e) => setKey(e.target.value)} required />
            <input style={{ ...field, flex: "2 1 180px", minWidth: 0 }} type={reveal ? "text" : "password"} placeholder={t("shared.value")} aria-label={t("shared.value")} value={value} onChange={(e) => setValue(e.target.value)} />
            <Btn onClick={() => save.mutate()} disabled={save.isPending || !key || !activeTeam}>{t("shared.add")}</Btn>
          </form>
        )}
        {save.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(save.error as Error).message}</div>}
      </Card>

      {isError && vars.length === 0 ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <Spinner />
      ) : (
        <div style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r2)", overflow: "hidden" }}>
          {vars.map((v) => (
            <div key={v.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 16px", borderTop: "1px solid var(--c-bd)" }}>
              <span className="mono" style={{ fontWeight: 600, fontSize: 13, width: 220 }}>{v.key}</span>
              <code className="mono" style={{ flex: 1, fontSize: 12, color: "var(--c-tx2)" }}>
                {reveal ? (v.value ?? "—") : "••••••••"}
              </code>
              {v.canWrite && (
                <button disabled={del.isPending && del.variables === v.id} aria-busy={(del.isPending && del.variables === v.id) || undefined} onClick={async () => { if (await confirm({ body: t("common.deleteConfirm"), danger: true })) del.mutate(v.id); }} style={{ background: "transparent", border: "none", color: "var(--c-r)", fontSize: 12, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6, opacity: del.isPending && del.variables === v.id ? 0.6 : 1 }}>{del.isPending && del.variables === v.id && <ActivitySpinner />}{t("shared.delete")}</button>
              )}
            </div>
          ))}
          {vars.length === 0 && <EmptyState icon={Variable} title={t("shared.emptyTitle")}>{t(scope.environmentId ? "shared.emptyEnvironment" : scope.projectId ? "shared.emptyProject" : "shared.empty")}</EmptyState>}
        </div>
      )}
    </div>
  );
}
