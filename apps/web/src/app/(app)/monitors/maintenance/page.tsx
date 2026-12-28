"use client";

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../../lib/api";
import { formatDateTime } from "../../../../lib/format-time";
import { fromZonedInputValue } from "../../../../lib/time-zone";
import { minutesBetween, weekdayName, WEEKDAYS } from "../../../../lib/maintenance";
import { teamAllows } from "../../../../lib/team-scope";
import type { MaintenanceWindow, Team } from "../../../../lib/types";
import { useT } from "../../../../i18n/provider";
import { useConfirm } from "../../../../components/confirm";
import { ErrorState } from "../../../../components/error-state";
import { Checkbox, Field, Select, TextInput } from "../../../../components/form";
import { PageHeader } from "../../../../components/page-header";
import { TeamPicker } from "../../../../components/team-picker";
import { TimeZoneSelect } from "../../../../components/time-zone-select";
import { useTimeZone } from "../../../../components/time-zone";
import { Badge, Btn, Card, EmptyState, SectionCard, Spinner } from "../../../../components/ui";

const dim: React.CSSProperties = { margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" };
const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12, alignItems: "end" };

export default function MaintenancePage() {
  const t = useT();
  const { data: allTeams = [], isLoading } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const teams = useMemo(() => allTeams.filter((tm) => !tm.clientAccess), [allTeams]);
  const [picked, setTeamId] = useState("");
  const team = teams.find((tm) => tm.id === picked) ?? teams[0];
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 820 }}>
      <PageHeader breadcrumb={[{ label: t("nav.uptime"), href: "/monitors" }, { label: t("monitors.maint.title") }]} title={t("monitors.maint.title")}>
        <p style={dim}>{t("monitors.maint.subtitle")}</p>
      </PageHeader>
      {isLoading ? <Spinner /> : !team ? (
        <Card style={{ padding: 16 }}><EmptyState>{t("statusPage.noTeam")}</EmptyState></Card>
      ) : (
        <>
          {teams.length > 1 && (
            <Field label={t("statusPage.teamLabel")} style={{ maxWidth: 320, marginBottom: 16 }}>
              <TeamPicker value={team.id} teams={teams} onChange={setTeamId} ariaLabel={t("statusPage.teamLabel")} />
            </Field>
          )}
          <TeamMaintenance key={team.id} team={team} />
        </>
      )}
    </div>
  );
}

function TeamMaintenance({ team }: { team: Team }) {
  const t = useT();
  const key = ["maintenance", team.id];
  const { data, isError, error, refetch } = useQuery({ queryKey: key, queryFn: () => api.listMaintenance(team.id), refetchInterval: 30_000, retry: false });
  const monitors = useQuery({ queryKey: ["monitors"], queryFn: () => api.listMonitors() });
  const servers = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers() });
  if (isError && !data) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (!data) return <Spinner />;
  const names = new Map([...(monitors.data ?? []), ...(servers.data ?? [])].map((x) => [x.id, x.name]));
  const canEdit = teamAllows(team, "monitors");
  return (
    <>
      {canEdit && <Plan team={team} monitors={(monitors.data ?? []).filter((m) => m.teamId === team.id)} servers={(servers.data ?? []).filter((s) => s.teamId === team.id)} />}
      <SectionCard title={t("monitors.maint.planned")}>
        {data.length === 0 ? <p style={dim}>{t("monitors.maint.none")}</p> : (
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 14 }}>
            {data.map((w) => <Row key={w.id} w={w} names={names} teamId={team.id} canEdit={canEdit} />)}
          </ul>
        )}
      </SectionCard>
    </>
  );
}

function Row({ w, names, teamId, canEdit }: { w: MaintenanceWindow; names: Map<string, string>; teamId: string; canEdit: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const del = useMutation({
    mutationFn: () => api.deleteMaintenance(w.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["maintenance", teamId] });
      qc.invalidateQueries({ queryKey: ["monitors"] });
    },
  });
  const active = w.state === "active";
  const ask = async () => {
    if (w.state === "completed" || (await confirm({ body: t(active ? "monitors.maint.endConfirm" : "monitors.maint.cancelConfirm"), danger: true }))) del.mutate();
  };
  const what = w.everything ? t("monitors.maint.everything") : [...w.serverIds, ...w.monitorIds].map((id) => names.get(id) ?? t("monitors.maint.gone")).join(", ");
  return (
    <li style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
      <div style={{ flex: "1 1 240px", minWidth: 0, display: "grid", gap: 2, fontSize: 13 }}>
        <strong style={{ overflowWrap: "anywhere" }}>{w.title}</strong>
        {w.startsAt && w.endsAt && <span style={{ color: "var(--c-tx2)" }}>{formatDateTime(w.startsAt)} – {formatDateTime(w.endsAt)}</span>}
        {w.repeat === "weekly" && <span style={{ color: "var(--c-tx3)", fontSize: 12 }}>{t("monitors.maint.everyWeek", { days: w.weekdays.map((d) => weekdayName(d)).join(", "), time: w.startTime ?? "", zone: w.timezone ?? "UTC" })}</span>}
        <span style={{ color: "var(--c-tx3)", fontSize: 12, overflowWrap: "anywhere" }}>{what}</span>
      </div>
      <Badge tone={active ? "warn" : "muted"}>{t(`monitors.maint.state_${w.state}`)}</Badge>
      {canEdit && <Btn variant="ghost" loading={del.isPending} onClick={ask}>{t(active && w.repeat === "once" ? "monitors.maint.endNow" : "monitors.maint.remove")}</Btn>}
      {del.isError && <span role="alert" style={{ flexBasis: "100%", fontSize: 12, color: "var(--c-r)" }}>{(del.error as Error).message}</span>}
    </li>
  );
}

function Plan({ team, monitors, servers }: { team: Team; monitors: { id: string; name: string }[]; servers: { id: string; name: string }[] }) {
  const t = useT();
  const qc = useQueryClient();
  const zone = useTimeZone();
  const [title, setTitle] = useState("");
  const [repeat, setRepeat] = useState<"once" | "weekly">("once");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [weekdays, setWeekdays] = useState<number[]>([7]);
  const [from, setFrom] = useState("02:00");
  const [until, setUntil] = useState("04:00");
  const [timezone, setTimezone] = useState(zone);
  useEffect(() => setTimezone(zone), [zone]); // known only after the profile was read
  const [everything, setEverything] = useState(false);
  const [monitorIds, setMonitorIds] = useState<string[]>([]);
  const [serverIds, setServerIds] = useState<string[]>([]);
  const flip = <T,>(list: T[], x: T) => (list.includes(x) ? list.filter((y) => y !== x) : [...list, x]);
  const iso = (local: string) => (fromZonedInputValue(local) ?? new Date(local)).toISOString();

  const add = useMutation({
    mutationFn: () => {
      const what = { teamId: team.id, title: title.trim(), everything, monitorIds: everything ? [] : monitorIds, serverIds: everything ? [] : serverIds };
      return api.createMaintenance(
        repeat === "once"
          ? { repeat, ...what, startsAt: iso(startsAt), endsAt: iso(endsAt) }
          : { repeat, ...what, weekdays, startTime: from, durationMin: minutesBetween(from, until), timezone: timezone || "UTC" },
      );
    },
    onSuccess: () => {
      setTitle("");
      setStartsAt("");
      setEndsAt("");
      setMonitorIds([]);
      setServerIds([]);
      setEverything(false);
      qc.invalidateQueries({ queryKey: ["maintenance", team.id] });
      qc.invalidateQueries({ queryKey: ["monitors"] });
    },
    meta: { successMessage: t("monitors.maint.added") },
  });
  const whenOk = repeat === "once" ? !!startsAt && !!endsAt && new Date(endsAt) > new Date(startsAt) : weekdays.length > 0 && !!from && !!until;
  const ready = !!title.trim() && whenOk && (everything || monitorIds.length + serverIds.length > 0);
  return (
    <SectionCard title={t("monitors.maint.plan")} desc={t("monitors.maint.planHint")}>
      <form onSubmit={(e) => { e.preventDefault(); if (ready) add.mutate(); }} style={{ display: "grid", gap: 14 }}>
        <div style={grid}>
          <Field label={t("statusPage.settings.maintName")} htmlFor="maint-title"><TextInput id="maint-title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} required /></Field>
          <Field label={t("monitors.maint.repeat")}>
            <Select value={repeat} onChange={(v) => setRepeat(v as "once" | "weekly")} options={[{ value: "once", label: t("monitors.maint.once") }, { value: "weekly", label: t("monitors.maint.weekly") }]} />
          </Field>
        </div>
        {repeat === "once" ? (
          <div style={grid}>
            <Field label={t("statusPage.settings.maintStarts")} htmlFor="maint-from" hint={t("common.inTimeZone", { zone })}><TextInput id="maint-from" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} required /></Field>
            <Field label={t("statusPage.settings.maintEnds")} htmlFor="maint-to" hint={t("common.inTimeZone", { zone })}><TextInput id="maint-to" type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} required /></Field>
          </div>
        ) : (
          <>
            <Choices legend={t("monitors.maint.days")} items={WEEKDAYS.map((d) => ({ id: d, name: weekdayName(d) }))} value={weekdays} onToggle={(d) => setWeekdays((l) => flip(l, d))} />
            <div style={grid}>
              <Field label={t("statusPage.settings.maintStarts")} htmlFor="maint-from"><TextInput id="maint-from" type="time" value={from} onChange={(e) => setFrom(e.target.value)} required /></Field>
              <Field label={t("statusPage.settings.maintEnds")} htmlFor="maint-to" hint={until && until <= from ? t("monitors.maint.nextDay") : undefined}><TextInput id="maint-to" type="time" value={until} onChange={(e) => setUntil(e.target.value)} required /></Field>
              <Field label={t("monitors.job.zone")} htmlFor="maint-zone"><TimeZoneSelect id="maint-zone" value={timezone} onChange={setTimezone} emptyLabel="UTC" /></Field>
            </div>
          </>
        )}
        <Checkbox checked={everything} onChange={setEverything} label={t("monitors.maint.everything")} />
        {!everything && servers.length > 0 && <Choices legend={t("monitors.maint.servers")} hint={t("monitors.maint.serversHint")} items={servers} value={serverIds} onToggle={(id) => setServerIds((l) => flip(l, id))} />}
        {!everything && monitors.length > 0 && <Choices legend={t("monitors.maint.monitors")} items={monitors} value={monitorIds} onToggle={(id) => setMonitorIds((l) => flip(l, id))} />}
        <div><Btn type="submit" className="phone-wide" loading={add.isPending} disabled={!ready}>{t("monitors.maint.add")}</Btn></div>
        {add.isError && <span role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{(add.error as Error).message}</span>}
      </form>
    </SectionCard>
  );
}

function Choices<T extends string | number>({ legend, hint, items, value, onToggle }: { legend: string; hint?: string; items: { id: T; name: string }[]; value: T[]; onToggle: (id: T) => void }) {
  return (
    <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
      <legend style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", padding: 0, marginBottom: 6 }}>{legend}</legend>
      {hint && <p style={{ margin: "0 0 8px", fontSize: 12, color: "var(--c-tx3)" }}>{hint}</p>}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 16px", maxHeight: 260, overflowY: "auto" }}>
        {items.map((x) => <Checkbox key={x.id} checked={value.includes(x.id)} onChange={() => onToggle(x.id)} label={<span style={{ overflowWrap: "anywhere" }}>{x.name}</span>} />)}
      </div>
    </fieldset>
  );
}
