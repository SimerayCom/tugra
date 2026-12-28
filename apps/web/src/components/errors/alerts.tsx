"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckInput } from "@/components/native-controls";
import { useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { ERROR_ALERTS, type ErrorAlertReason, type ErrorGroupDetail, type ErrorSource, type UpdateErrorSource } from "../../lib/app-errors";
import { formatDateTime } from "../../lib/format-time";
import { EscalationSteps, stepDrafts, stepInput, type StepDraft } from "../escalation-steps";
import { useToast } from "../toast";
import { Btn, SectionCard } from "../ui";
import { useMayChange } from "./source-state";

const text = { margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.55, overflowWrap: "anywhere" } as const;

/** What people were told about an open error, and taking it. */
export function ErrorAlertCard({ g }: { g: ErrorGroupDetail }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const act = useMutation({
    mutationFn: (take: boolean) => api.acknowledgeError(g.id, take),
    onSuccess: (next) => {
      qc.setQueryData(["error-groups", g.id], next);
      void qc.invalidateQueries({ queryKey: ["error-groups", "list"] });
    },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("appErrors.changeFailed"), "error"),
  });
  const a = g.status === "open" ? g.alert : null;
  if (!a) return null;
  const taken = g.acknowledgedAt;
  const unheard = a.announcedAt !== null && a.told === 0;
  const when = unheard ? null : a.announcedAt ? t(`appErrors.alerts.told.${a.reason}`, { time: formatDateTime(a.announcedAt) }) : a.waitsUntil ? t("appErrors.alerts.waits", { time: formatDateTime(a.waitsUntil) }) : taken ? null : t("appErrors.alerts.soon");
  return (
    <SectionCard title={t("appErrors.alerts.title")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {when && <p style={text}>{when}</p>}
        {unheard && <p style={text}>{t("appErrors.alerts.toldNobody")} <Link className="tg-link" href="/notifications">{t("appErrors.alerts.choose")}</Link></p>}
        <p role="status" style={text}>
          {taken
            ? a.acknowledgedBy ? t("appErrors.alerts.takenBy", { who: a.acknowledgedBy, time: formatDateTime(taken) }) : t("appErrors.alerts.taken", { time: formatDateTime(taken) })
            : `${t("appErrors.alerts.nobody")}${a.escalated > 0 ? ` ${t("appErrors.alerts.further", { n: a.escalated })}` : ""}`}
        </p>
        <div><Btn className="phone-wide" variant="ghost" loading={act.isPending} onClick={() => act.mutate(!taken)}>{t(taken ? "appErrors.alerts.giveBack" : "appErrors.alerts.take")}</Btn></div>
      </div>
    </SectionCard>
  );
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** What of a source is announced, to whom, and who is told when nobody takes it. */
export function AlertSettings({ s }: { s: ErrorSource }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const mayChange = useMayChange(s);
  const { data: all } = useQuery({ queryKey: ["channels"], queryFn: () => api.listChannels() });
  // null: not touched, then it shows what the hub has
  const [newOn, setOn] = useState<ErrorAlertReason[] | null>(null);
  const [newSteps, setSteps] = useState<StepDraft[] | null>(null);
  const on = newOn ?? s.alertOn;
  const steps = newSteps ?? stepDrafts(s.escalation);
  const channels = (all ?? []).filter((c) => c.teamId === s.teamId);
  const hears = channels.filter((c) => c.enabled && (c.categories?.includes("errors") || on.some((r) => c.eventTypes.includes(`error_${r}`))));
  const change: UpdateErrorSource = {
    ...(newOn && !same(ERROR_ALERTS.filter((r) => newOn.includes(r)), ERROR_ALERTS.filter((r) => s.alertOn.includes(r))) ? { alertOn: ERROR_ALERTS.filter((r) => newOn.includes(r)) } : {}),
    ...(newSteps && !same(stepInput(newSteps), s.escalation) ? { escalation: stepInput(newSteps) } : {}),
  };
  const save = useMutation({
    mutationFn: () => api.updateErrorSource(s.id, change),
    onSuccess: (next) => {
      qc.setQueryData<ErrorSource[]>(["error-sources"], (list) => list?.map((x) => (x.id === next.id ? next : x)));
      setOn(null);
      setSteps(null);
      toast(t("appErrors.saved"), "success");
    },
  });
  if (!mayChange) return null;
  return (
    <SectionCard title={t("appErrors.alerts.title")}>
      <form
        style={{ display: "flex", flexDirection: "column", gap: 14 }}
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <fieldset style={{ border: 0, margin: 0, padding: 0, display: "grid", gap: 8 }}>
          <legend style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", padding: 0, marginBottom: 6 }}>{t("appErrors.alerts.when")}</legend>
          {ERROR_ALERTS.map((r) => (
            <label key={r} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, minHeight: 32 }}>
              <CheckInput checked={on.includes(r)} onChange={() => setOn(on.includes(r) ? on.filter((x) => x !== r) : [...on, r])} /> {t(`appErrors.alerts.on.${r}`)}
            </label>
          ))}
        </fieldset>
        {all && on.length > 0 && (
          <p style={{ ...text, color: hears.length ? "var(--c-tx2)" : "var(--c-am)" }}>
            {hears.length ? t("appErrors.alerts.to", { names: hears.map((c) => (c.minSeverity === "critical" ? t("appErrors.alerts.onlyCrashes", { name: c.name }) : c.name)).join(", ") }) : t("appErrors.alerts.toNobody")} <Link className="tg-link" href="/notifications">{t("appErrors.alerts.choose")}</Link>
          </p>
        )}
        {on.length > 0 && (channels.length > 0 || steps.length > 0) && <EscalationSteps channels={channels} value={steps} onChange={setSteps} title={t("appErrors.alerts.ifNobody")} />}
        {save.isError && <p role="alert" style={{ ...text, color: "var(--c-r)" }}>{save.error.message}</p>}
        <div><Btn type="submit" variant="ghost" loading={save.isPending} disabled={save.isPending || !Object.keys(change).length}>{t("appErrors.alerts.save")}</Btn></div>
      </form>
    </SectionCard>
  );
}
