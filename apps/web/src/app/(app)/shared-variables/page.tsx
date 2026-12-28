"use client";

import { TeamPicker } from "../../../components/team-picker";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Variable } from "lucide-react";
import { api } from "../../../lib/api";
import { useT } from "../../../i18n/provider";
import { useToast } from "../../../components/toast";
import { ActivitySpinner, Badge, Btn, Card, EmptyState, Spinner } from "../../../components/ui";
import { ErrorState } from "../../../components/error-state";
import { useConfirm } from "../../../components/confirm";
import { TextBtn } from "@/components/choice";
import { VariableRotation } from "../../../components/variable-rotation";
import { CheckInput } from "@/components/native-controls";
import { VariableScopeSelect } from "../../../components/variable-scope-select";
import type { VariableScope } from "../../../lib/types";
import { PageTitle } from "../../../components/page-header";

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
  const [writeOnly, setWriteOnly] = useState(false);
  const [reveal, setReveal] = useState(false);

  const invalidate = () => Promise.all([qc.invalidateQueries({ queryKey: varsKey }), qc.invalidateQueries({ queryKey: ["variableRotation", activeTeam] })]);
  // Setting a variable again keeps its mark unless the box says something else, so a write-only one is never opened by accident.
  const existing = vars.find((v) => v.key === key);
  const hides = writeOnly || !!existing?.writeOnly;
  const save = useMutation({
    mutationFn: () => api.setSharedVar(activeTeam, key, value, scope, hides || undefined),
    onSuccess: () => { setKey(""); setValue(""); setWriteOnly(false); invalidate(); },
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
    setWriteOnly(false);
    setReveal(false);
    save.reset();
  };

  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 720 }}>
      <PageTitle title={t("shared.title")} subtitle={t("shared.subtitle")} />

      <Card style={{ padding: 16, marginBottom: 20 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
          <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("shared.team")}</span>
          <TeamPicker value={activeTeam} onChange={(id) => switchTo({}, id)} teams={teams} ariaLabel={t("shared.team")} style={{ width: "auto", minWidth: 160 }} />
          <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("shared.scope")}</span>
          <VariableScopeSelect teamId={activeTeam} value={scope} onChange={(next) => switchTo(next)} style={{ width: "auto", minWidth: 160, maxWidth: "100%" }} />
          <div style={{ flex: 1 }} />
          <TextBtn onClick={() => setReveal((v) => !v)} className="px-2.5 text-[13px] text-(--c-tx3)">
            {reveal ? t("shared.hide") : t("shared.reveal")}
          </TextBtn>
        </div>
        {canWrite && (
          <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <input style={{ ...field, flex: "1 1 180px", minWidth: 0 }} placeholder={t("shared.key")} aria-label={t("shared.key")} value={key} onChange={(e) => setKey(e.target.value)} required />
            <input style={{ ...field, flex: "2 1 180px", minWidth: 0 }} type={reveal ? "text" : "password"} placeholder={t("shared.value")} aria-label={t("shared.value")} value={value} onChange={(e) => setValue(e.target.value)} />
            <Btn onClick={() => save.mutate()} disabled={save.isPending || !key || !activeTeam}>{t("shared.add")}</Btn>
            <label style={{ flexBasis: "100%", display: "flex", alignItems: "center", gap: 8, minHeight: 32, fontSize: 13, color: "var(--c-tx2)" }}>
              <CheckInput checked={hides} disabled={!!existing?.writeOnly} onChange={(e) => setWriteOnly(e.target.checked)} />
              <span>{t("shared.writeOnlyLabel")}</span>
            </label>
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
            <div key={v.id} style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 12, padding: "10px 16px", borderTop: "1px solid var(--c-bd)" }}>
              <span className="mono" style={{ fontWeight: 600, fontSize: 13, flex: "1 1 180px", overflowWrap: "anywhere" }}>{v.key}</span>
              {v.writeOnly ? (
                <span style={{ flex: "2 1 160px", fontSize: 12, color: "var(--c-tx3)" }}><Badge>{t("shared.writeOnly")}</Badge></span>
              ) : (
                <code className="mono" style={{ flex: "2 1 160px", fontSize: 12, color: "var(--c-tx2)", overflowWrap: "anywhere" }}>
                  {reveal ? (v.value ?? "—") : "••••••••"}
                </code>
              )}
              {v.canWrite && (
                <TextBtn className="gap-1.5 text-xs text-(--c-r)" disabled={del.isPending && del.variables === v.id} aria-busy={(del.isPending && del.variables === v.id) || undefined} onClick={async () => { if (await confirm({ body: t("common.deleteConfirm"), danger: true })) del.mutate(v.id); }}>{del.isPending && del.variables === v.id && <ActivitySpinner />}{t("shared.delete")}</TextBtn>
              )}
            </div>
          ))}
          {vars.length === 0 && <EmptyState icon={Variable} title={t("shared.emptyTitle")}>{t(scope.environmentId ? "shared.emptyEnvironment" : scope.projectId ? "shared.emptyProject" : "shared.empty")}</EmptyState>}
        </div>
      )}
      {canWrite && <div style={{ marginTop: 20 }}><VariableRotation key={activeTeam} teamId={activeTeam} /></div>}
    </div>
  );
}
