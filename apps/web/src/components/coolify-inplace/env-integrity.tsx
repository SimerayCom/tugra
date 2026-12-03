"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { EnvIntegrityApp, EnvIntegrityCampaignReport, EnvIntegrityClass, EnvIntegrityReport } from "@tugra/shared";
import { api } from "../../lib/api";
import { useT } from "../../i18n/provider";
import { Badge, Btn, SectionCard } from "../ui";
import { useToast } from "../toast";
import { takeoverErrorText } from "./takeover-error";

const CLASS_TONE: Record<EnvIntegrityClass, "ok" | "muted" | "danger" | "warn"> = { expected: "ok", carried_missing: "muted", foreign: "danger", other: "warn", empty: "warn" };
/** An app that needs the owner: a variable that belongs to another project, or one that differs for no known reason. */
const repairable = (a: EnvIntegrityApp): boolean => a.keys.some((k) => k.class === "foreign" || k.class === "other");

/**
 * One server's integrity report: per app the variables whose value differs from the app's own Coolify container, by NAME and class (never a value).
 * An app with a foreign or an unexplained difference offers one Repair button (the owner's): it sets those variables back to the values of the app's own
 * Coolify container and the check reads the app again. Mobile first: one column, wrapping rows, 44px targets.
 */
function ServerReport({ report, onChange }: { report: EnvIntegrityReport; onChange: (r: EnvIntegrityReport) => void }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const repair = useMutation({
    mutationFn: (a: EnvIntegrityApp) => api.repairEnvInPlace(report.takeoverId as string, a.itemRef),
    onMutate: (a) => setBusy(a.itemRef),
    onSettled: () => setBusy(null),
    onSuccess: (r) => {
      toast(t("coolifyInPlace.envIntegrity.repaired", { name: r.name, count: r.repaired.length }), "success");
      const apps = report.apps.map((x) => (x.itemRef === r.itemRef ? r.after : x));
      const count = (cls: EnvIntegrityClass): number => apps.reduce((n, x) => n + x.keys.filter((k) => k.class === cls).length, 0);
      onChange({ ...report, apps, foreign: count("foreign"), other: count("other"), empty: count("empty"), unreadable: apps.filter((x) => x.state === "unreadable").length });
      void qc.invalidateQueries({ queryKey: ["coolify-inplace"] });
      void qc.invalidateQueries({ queryKey: ["run-inplace"] });
    },
    onError: (e) => toast(takeoverErrorText(t, e), "error"),
  });
  if (report.none) return <p data-testid="env-integrity-none" style={{ margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>{t("coolifyInPlace.envIntegrity.none", { server: report.serverName })}</p>;
  const clean = report.apps.every((a) => a.state === "ok") && report.apps.length > 0;
  return (
    <div data-testid="env-integrity-server" style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{report.serverName}</strong>
      <p data-testid="env-integrity-summary" role={report.foreign > 0 ? "alert" : "status"} style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: report.foreign > 0 ? "var(--c-r)" : "var(--c-tx2)" }}>
        {report.apps.length === 0 ? t("coolifyInPlace.envIntegrity.noApps") : clean ? t("coolifyInPlace.envIntegrity.clean") : t("coolifyInPlace.envIntegrity.summary", { foreign: report.foreign, other: report.other, empty: report.empty ?? 0, unreadable: report.unreadable })}
      </p>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 8 }}>
        {report.apps
          .filter((a) => a.state !== "ok")
          .map((a) => (
            <li key={a.itemRef} data-testid="env-integrity-app" data-state={a.state} style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
              <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{a.name}</strong>
              {a.state === "unreadable" && <p role="note" style={{ margin: 0, fontSize: 12, color: "var(--c-am)", lineHeight: 1.5 }}>{t("coolifyInPlace.envIntegrity.unreadable")}</p>}
              {a.keys.map((k) => (
                <div key={k.name} data-testid="env-integrity-key" data-class={k.class} style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", fontSize: 12 }}>
                  <span className="mono" style={{ overflowWrap: "anywhere", flex: "1 1 160px", minWidth: 0 }}>{k.name}</span>
                  <Badge tone={CLASS_TONE[k.class]}>{t(`coolifyInPlace.envIntegrity.class.${k.class}`)}</Badge>
                </div>
              ))}
              {repairable(a) && report.takeoverId && (
                <>
                  <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>{t("coolifyInPlace.envIntegrity.repairHint")}</p>
                  <Btn onClick={() => repair.mutate(a)} disabled={repair.isPending} loading={busy === a.itemRef} style={{ minHeight: 44, alignSelf: "flex-start" }}>
                    {t("coolifyInPlace.envIntegrity.repair", { name: a.name })}
                  </Btn>
                </>
              )}
            </li>
          ))}
      </ul>
    </div>
  );
}

/** The environment integrity of one server, read when the owner asks (it reads the containers on the server). */
export function EnvIntegrityPanel({ serverId }: { serverId: string }) {
  const t = useT();
  const toast = useToast();
  const [report, setReport] = useState<EnvIntegrityReport | null>(null);
  const check = useMutation({ mutationFn: () => api.envIntegrityServer(serverId), onSuccess: setReport, onError: () => toast(t("coolifyInPlace.envIntegrity.failed"), "error") });
  return (
    <SectionCard title={t("coolifyInPlace.envIntegrity.title")} desc={t("coolifyInPlace.envIntegrity.desc")} style={{ marginBottom: 0 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <Btn variant="ghost" onClick={() => check.mutate()} loading={check.isPending} style={{ minHeight: 44, alignSelf: "flex-start" }}>
          {check.isPending ? t("coolifyInPlace.envIntegrity.checking") : report ? t("coolifyInPlace.envIntegrity.checkAgain") : t("coolifyInPlace.envIntegrity.check")}
        </Btn>
        {report && <ServerReport report={report} onChange={setReport} />}
      </div>
    </SectionCard>
  );
}

/** The same for every in-place server of a campaign: one section on the campaign page. */
export function EnvIntegrityFleet({ campaignId }: { campaignId: string }) {
  const t = useT();
  const toast = useToast();
  const [report, setReport] = useState<EnvIntegrityCampaignReport | null>(null);
  const check = useMutation({ mutationFn: () => api.envIntegrityCampaign(campaignId), onSuccess: setReport, onError: () => toast(t("coolifyInPlace.envIntegrity.failed"), "error") });
  const replace = (r: EnvIntegrityReport) => {
    if (!report) return;
    const servers = report.servers.map((s) => (s.serverId === r.serverId ? r : s));
    setReport({ ...report, servers, foreign: servers.reduce((n, s) => n + s.foreign, 0), other: servers.reduce((n, s) => n + s.other, 0), empty: servers.reduce((n, s) => n + (s.empty ?? 0), 0), unreadable: servers.reduce((n, s) => n + s.unreadable, 0) });
  };
  return (
    <SectionCard title={t("coolifyInPlace.envIntegrity.title")} desc={t("coolifyInPlace.envIntegrity.desc")} style={{ marginBottom: 0 }}>
      <div data-testid="env-integrity-fleet" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Btn variant="ghost" onClick={() => check.mutate()} loading={check.isPending} style={{ minHeight: 44, alignSelf: "flex-start" }}>
          {check.isPending ? t("coolifyInPlace.envIntegrity.checking") : report ? t("coolifyInPlace.envIntegrity.checkAgain") : t("coolifyInPlace.envIntegrity.checkCampaign")}
        </Btn>
        {report && report.servers.length === 0 && <p style={{ margin: 0, fontSize: 13, color: "var(--c-tx2)" }}>{t("coolifyInPlace.envIntegrity.noServers")}</p>}
        {report?.servers.map((s) => <ServerReport key={s.serverId} report={s} onChange={replace} />)}
      </div>
    </SectionCard>
  );
}
