"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "../i18n/provider";
import { api } from "../lib/api";
import { formatDateTime } from "../lib/format-time";
import { minutesBetween, weekdayName, WEEKDAYS } from "../lib/maintenance";
import { fromZonedInputValue } from "../lib/time-zone";
import type { DeployFreeze, DeployGateSettings, DeployScanRule, ScanLevel } from "../lib/types";
import { deployGateKey } from "./deploy-gate-box";
import { Checkbox, Field, NumberInput, Select, TextInput } from "./form";
import { TimeZoneSelect } from "./time-zone-select";
import { useTimeZone } from "./time-zone";
import { Btn, SectionCard } from "./ui";

const NOTE = { fontSize: 12, color: "var(--c-tx3)", margin: "2px 0 0 24px" } as const;
const grid = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12, alignItems: "end" } as const;
const MAX_FREEZES = 10;
const WAIT = { min: 5, max: 1440 };
const SCAN_LEVELS: readonly ScanLevel[] = ["critical", "high", "medium", "low"];
const MAX_IGNORED = 100;
const ADVISORY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/** "HH:MM" some minutes after another one. */
export function clockAfter(from: string, minutes: number): string {
  const min = (Number(from.slice(0, 2)) * 60 + Number(from.slice(3, 5)) + minutes) % 1440;
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

function freezeText(t: ReturnType<typeof useT>, f: DeployFreeze): string {
  return f.repeat === "once"
    ? t("deployGate.freezeOnce", { from: formatDateTime(f.startsAt), to: formatDateTime(f.endsAt) })
    : t("deployGate.freezeWeekly", { days: f.weekdays.map((d) => weekdayName(d)).join(", "), from: f.startTime, to: clockAfter(f.startTime, f.durationMin), zone: f.timezone });
}

/** What a deployment of the app has to pass before it starts: an approval, passed tests, no freeze, an image without known vulnerabilities. Everything is off until it is saved. */
export function DeployGateCard({ id }: { id: string }) {
  const t = useT();
  const qc = useQueryClient();
  const key = deployGateKey(id);
  const { data: v } = useQuery({ queryKey: key, queryFn: () => api.getDeployGate(id) });
  const [draft, setDraft] = useState<DeployGateSettings | null>(null); // null = as saved
  const [adding, setAdding] = useState(false);
  const [ignoring, setIgnoring] = useState(false);
  const save = useMutation({
    mutationFn: (s: DeployGateSettings) => api.setDeployGate(id, s),
    onSuccess: (saved) => {
      qc.setQueryData(key, saved);
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ["deployments", id] });
    },
    meta: { successMessage: t("apps.saved") },
  });
  if (!v?.available) return null;
  const s = draft ?? v.settings;
  const set = (over: Partial<DeployGateSettings>) => setDraft({ ...s, ...over });
  const gone = s.testProfileId && !v.profiles.some((p) => p.id === s.testProfileId);
  const waitOk = !s.testProfileId || (Number.isInteger(s.testWaitMin) && s.testWaitMin >= WAIT.min && s.testWaitMin <= WAIT.max);
  const noTests = !v.testsAvailable ? t("deployGate.testsNotGit") : !v.profiles.length ? t("deployGate.testsNoProfiles") : null;
  return (
    <SectionCard title={t("deployGate.title")} desc={t("deployGate.desc")}>
      <div style={{ display: "grid", gap: 16 }}>
        <div>
          <Checkbox checked={s.approval} disabled={save.isPending} onChange={(approval) => set({ approval })} label={t("deployGate.approval")} />
          <p style={NOTE}>{t("deployGate.approvalHint")}</p>
        </div>

        <div style={{ display: "grid", gap: 12 }}>
          <Field label={t("deployGate.tests")} htmlFor="gate-tests" hint={noTests ?? t("deployGate.testsHint")}>
            <Select
              id="gate-tests"
              value={s.testProfileId ?? ""}
              disabled={save.isPending || (!!noTests && !s.testProfileId)}
              onChange={(p) => set({ testProfileId: p || null })}
              options={[{ value: "", label: t("deployGate.testsNone") }, ...v.profiles.map((p) => ({ value: p.id, label: p.name })), ...(gone ? [{ value: s.testProfileId!, label: t("deployGate.profileGone") }] : [])]}
            />
          </Field>
          {s.testProfileId && (
            <div style={grid}>
              <Field label={t("deployGate.waitMin")} htmlFor="gate-wait">
                <NumberInput id="gate-wait" min={WAIT.min} max={WAIT.max} value={Number.isNaN(s.testWaitMin) ? "" : s.testWaitMin} disabled={save.isPending} aria-invalid={!waitOk || undefined} onChange={(e) => set({ testWaitMin: e.target.valueAsNumber })} />
              </Field>
              <Field label={t("deployGate.whenUnknown")} htmlFor="gate-unknown" hint={t("deployGate.whenUnknownHint")}>
                <Select id="gate-unknown" value={s.whenUnknown} disabled={save.isPending} onChange={(x) => set({ whenUnknown: x as "stop" | "pass" })} options={[{ value: "stop", label: t("deployGate.unknown_stop") }, { value: "pass", label: t("deployGate.unknown_pass") }]} />
              </Field>
            </div>
          )}
        </div>

        <ScanRule
          rule={s.scan}
          unavailable={v.scanUnavailable}
          found={[...new Set(v.deployments.flatMap((d) => d.scan?.findings.map((f) => f.id) ?? []))]}
          busy={save.isPending}
          ignoring={ignoring}
          setIgnoring={setIgnoring}
          onChange={(scan) => set({ scan })}
        />

        <div>
          <div style={{ fontSize: 13, fontWeight: 600, color: "var(--c-tx2)" }}>{t("deployGate.freezes")}</div>
          <p style={{ ...NOTE, marginLeft: 0 }}>{t("deployGate.freezesHint")}</p>
          <ul style={{ margin: "8px 0", padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
            {!s.freezes.length && <li style={{ fontSize: 13, color: "var(--c-tx3)" }}>{t("deployGate.noFreeze")}</li>}
            {s.freezes.map((f, i) => (
              <li key={`${i}:${JSON.stringify(f)}`} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 13 }}>
                <span style={{ flex: 1, minWidth: 200 }}>{freezeText(t, f)}</span>
                <Btn variant="ghost" disabled={save.isPending} aria-label={t("deployGate.removeFreeze", { what: freezeText(t, f) })} onClick={() => set({ freezes: s.freezes.filter((_, j) => j !== i) })}>{t("common.remove")}</Btn>
              </li>
            ))}
          </ul>
          {adding ? (
            <FreezeForm onCancel={() => setAdding(false)} onAdd={(f) => { set({ freezes: [...s.freezes, f] }); setAdding(false); }} />
          ) : (
            s.freezes.length < MAX_FREEZES && <Btn variant="ghost" disabled={save.isPending} onClick={() => setAdding(true)}>{t("deployGate.addFreeze")}</Btn>
          )}
        </div>

        {save.isError && <span role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{(save.error as Error).message}</span>}
        {draft && (
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <Btn className="phone-wide" loading={save.isPending} disabled={!waitOk || adding || ignoring} onClick={() => save.mutate(s)}>{t("deployGate.save")}</Btn>
            <Btn variant="ghost" disabled={save.isPending} onClick={() => { setDraft(null); setAdding(false); setIgnoring(false); }}>{t("common.cancel")}</Btn>
            <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("deployGate.unsaved")}</span>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

/** Known vulnerabilities in the image: from which level on they stop a deployment, and what is ignored for a while. */
function ScanRule({ rule, unavailable, found, busy, ignoring, setIgnoring, onChange }: { rule: DeployScanRule | null; unavailable: "off" | "kind" | null; found: string[]; busy: boolean; ignoring: boolean; setIgnoring: (on: boolean) => void; onChange: (r: DeployScanRule | null) => void }) {
  const t = useT();
  const why = unavailable ? t(`deployGate.scanNo_${unavailable}`) : null;
  const pick = (from: string) => {
    if (!from) setIgnoring(false);
    onChange(from ? { onlyFixable: false, whenUnknown: "stop", ignore: [], ...rule, from: from as ScanLevel } : null);
  };
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <Field label={t("deployGate.scan")} htmlFor="gate-scan" hint={why ?? t("deployGate.scanHint")}>
        <Select id="gate-scan" value={rule?.from ?? ""} disabled={busy || (!!why && !rule)} onChange={pick} options={[{ value: "", label: t("deployGate.scanNone") }, ...SCAN_LEVELS.map((l) => ({ value: l, label: t(`deployGate.scan_${l}`) }))]} />
      </Field>
      {rule && (
        <>
          <Checkbox checked={rule.onlyFixable} disabled={busy} onChange={(onlyFixable) => onChange({ ...rule, onlyFixable })} label={t("deployGate.scanFixable")} />
          <Field label={t("deployGate.scanUnknown")} htmlFor="gate-scan-unknown" hint={t("deployGate.scanUnknownHint")}>
            <Select id="gate-scan-unknown" value={rule.whenUnknown} disabled={busy} onChange={(x) => onChange({ ...rule, whenUnknown: x as "stop" | "pass" })} options={[{ value: "stop", label: t("deployGate.unknown_stop") }, { value: "pass", label: t("deployGate.scanUnknown_pass") }]} />
          </Field>
          <div>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--c-tx2)" }}>{t("deployGate.ignored")}</div>
            <p style={{ ...NOTE, marginLeft: 0 }}>{t("deployGate.ignoredHint")}</p>
            <ul style={{ margin: "8px 0", padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
              {!rule.ignore.length && <li style={{ fontSize: 13, color: "var(--c-tx3)" }}>{t("deployGate.noneIgnored")}</li>}
              {rule.ignore.map((x, i) => (
                <li key={`${i}:${x.id}`} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 13 }}>
                  <span style={{ flex: 1, minWidth: 200, overflowWrap: "anywhere" }}>{t(new Date(x.until) > new Date() ? "deployGate.ignoredUntil" : "deployGate.ignoredOver", { id: x.id, until: formatDateTime(x.until) })}</span>
                  <Btn variant="ghost" disabled={busy} aria-label={t("deployGate.removeFreeze", { what: x.id })} onClick={() => onChange({ ...rule, ignore: rule.ignore.filter((_, j) => j !== i) })}>{t("common.remove")}</Btn>
                </li>
              ))}
            </ul>
            {ignoring ? (
              <IgnoreForm found={found} onCancel={() => setIgnoring(false)} onAdd={(x) => { onChange({ ...rule, ignore: [...rule.ignore.filter((y) => y.id.toLowerCase() !== x.id.toLowerCase()), x] }); setIgnoring(false); }} />
            ) : (
              rule.ignore.length < MAX_IGNORED && <Btn variant="ghost" disabled={busy} onClick={() => setIgnoring(true)}>{t("deployGate.addIgnored")}</Btn>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function IgnoreForm({ found, onAdd, onCancel }: { found: string[]; onAdd: (x: { id: string; until: string }) => void; onCancel: () => void }) {
  const t = useT();
  const zone = useTimeZone();
  const [id, setId] = useState("");
  const [until, setUntil] = useState("");
  const end = until ? (fromZonedInputValue(until) ?? new Date(until)) : null;
  const ready = ADVISORY.test(id.trim()) && !!end && end > new Date();
  return (
    <div role="group" aria-label={t("deployGate.addIgnored")} style={{ display: "grid", gap: 12, padding: 12, border: "1px solid var(--c-bd)", borderRadius: "var(--r1)" }}>
      <div style={grid}>
        <Field label={t("deployGate.advisory")} htmlFor="gate-ignore-id" hint={t("deployGate.advisoryHint")}>
          <TextInput id="gate-ignore-id" mono list="gate-ignore-found" autoCapitalize="characters" autoComplete="off" spellCheck={false} maxLength={80} value={id} onChange={(e) => setId(e.target.value)} />
          <datalist id="gate-ignore-found">{found.map((f) => <option key={f} value={f} />)}</datalist>
        </Field>
        <Field label={t("deployGate.until")} htmlFor="gate-ignore-until" hint={t("common.inTimeZone", { zone })}>
          <TextInput id="gate-ignore-until" type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
        </Field>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Btn variant="ghost" disabled={!ready} onClick={() => onAdd({ id: id.trim(), until: end!.toISOString() })}>{t("deployGate.add")}</Btn>
        <Btn variant="ghost" onClick={onCancel}>{t("common.cancel")}</Btn>
      </div>
    </div>
  );
}

function FreezeForm({ onAdd, onCancel }: { onAdd: (f: DeployFreeze) => void; onCancel: () => void }) {
  const t = useT();
  const zone = useTimeZone();
  const [repeat, setRepeat] = useState<"weekly" | "once">("weekly");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [weekdays, setWeekdays] = useState<number[]>([5]);
  const [from, setFrom] = useState("16:00");
  const [until, setUntil] = useState("23:59");
  const [timezone, setTimezone] = useState(zone);
  useEffect(() => setTimezone(zone), [zone]); // known only after the profile was read
  const iso = (local: string) => (fromZonedInputValue(local) ?? new Date(local)).toISOString();
  const ready = repeat === "once" ? !!startsAt && !!endsAt && new Date(endsAt) > new Date(startsAt) : weekdays.length > 0 && !!from && !!until;
  const add = () =>
    onAdd(repeat === "once" ? { repeat, startsAt: iso(startsAt), endsAt: iso(endsAt) } : { repeat, weekdays: [...weekdays].sort((a, b) => a - b), startTime: from, durationMin: minutesBetween(from, until), timezone: timezone || "UTC" });
  return (
    <div role="group" aria-label={t("deployGate.addFreeze")} style={{ display: "grid", gap: 12, padding: 12, border: "1px solid var(--c-bd)", borderRadius: "var(--r1)" }}>
      <Field label={t("monitors.maint.repeat")} htmlFor="gate-repeat" style={{ maxWidth: 240 }}>
        <Select id="gate-repeat" value={repeat} onChange={(x) => setRepeat(x as "weekly" | "once")} options={[{ value: "weekly", label: t("monitors.maint.weekly") }, { value: "once", label: t("monitors.maint.once") }]} />
      </Field>
      {repeat === "once" ? (
        <div style={grid}>
          <Field label={t("deployGate.from")} htmlFor="gate-from" hint={t("common.inTimeZone", { zone })}><TextInput id="gate-from" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} /></Field>
          <Field label={t("deployGate.until")} htmlFor="gate-until" hint={t("common.inTimeZone", { zone })}><TextInput id="gate-until" type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} /></Field>
        </div>
      ) : (
        <>
          <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
            <legend style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", padding: 0, marginBottom: 6 }}>{t("monitors.maint.days")}</legend>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 16px" }}>
              {WEEKDAYS.map((d) => <Checkbox key={d} checked={weekdays.includes(d)} onChange={(on) => setWeekdays((l) => (on ? [...l, d] : l.filter((x) => x !== d)))} label={weekdayName(d)} />)}
            </div>
          </fieldset>
          <div style={grid}>
            <Field label={t("deployGate.from")} htmlFor="gate-from"><TextInput id="gate-from" type="time" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
            <Field label={t("deployGate.until")} htmlFor="gate-until" hint={until && until <= from ? t("monitors.maint.nextDay") : undefined}><TextInput id="gate-until" type="time" value={until} onChange={(e) => setUntil(e.target.value)} /></Field>
            <Field label={t("deployGate.zone")} htmlFor="gate-zone"><TimeZoneSelect id="gate-zone" value={timezone} onChange={setTimezone} emptyLabel="UTC" /></Field>
          </div>
        </>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Btn variant="ghost" disabled={!ready} onClick={add}>{t("deployGate.add")}</Btn>
        <Btn variant="ghost" onClick={onCancel}>{t("common.cancel")}</Btn>
      </div>
    </div>
  );
}
