"use client";

import { useT } from "../i18n/provider";
import { UNITS, needsClockRoom, scheduleSentence, splitSeconds, type JobSchedule, type Unit } from "../lib/job-ping";
import { browserTimeZone } from "../lib/time-zone";
import { Field, Select, TextInput } from "./form";
import { TimeZoneSelect } from "./time-zone-select";

/** The form's own state: text as it is typed, so a field can be empty while it is edited. */
export interface JobDraft {
  by: "every" | "cron";
  every: string;
  everyUnit: Unit;
  cron: string;
  timezone: string;
  grace: string;
  graceUnit: Unit;
}

export function jobDraft(s?: JobSchedule | null): JobDraft {
  const every = splitSeconds(s?.everySec ?? 86400);
  const grace = splitSeconds(s?.graceSec ?? 1800);
  return { by: s?.cron ? "cron" : "every", every: String(every.n), everyUnit: every.unit, cron: s?.cron ?? "0 3 * * *", timezone: s?.timezone ?? browserTimeZone(), grace: String(grace.n), graceUnit: grace.unit };
}

const seconds = (n: string, unit: Unit): number => Math.max(60, Math.round((Number(n) || 0) * UNITS[unit]));

/** The fields as the hub takes them. */
export function jobSchedule(d: JobDraft): JobSchedule {
  const byCron = d.by === "cron";
  return { everySec: byCron ? null : seconds(d.every, d.everyUnit), cron: byCron ? d.cron.trim() : null, timezone: byCron ? d.timezone || "UTC" : null, graceSec: seconds(d.grace, d.graceUnit) };
}

export function jobInput(d: JobDraft): { everySec: number; graceSec: number } | { cron: string; timezone: string; graceSec: number } {
  const s = jobSchedule(d);
  return s.cron !== null ? { cron: s.cron, timezone: s.timezone!, graceSec: s.graceSec } : { everySec: s.everySec!, graceSec: s.graceSec };
}

/** When a ping is expected, and the sentence that says what will happen. */
export function JobPingFields({ value, onChange }: { value: JobDraft; onChange: (d: JobDraft) => void }) {
  const t = useT();
  const set = (p: Partial<JobDraft>) => onChange({ ...value, ...p });
  const units = (Object.keys(UNITS) as Unit[]).map((u) => ({ value: u, label: t(`monitors.job.unit_${u}`) }));
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12, alignItems: "end" }}>
        <Field label={t("monitors.job.schedule")}>
          <Select value={value.by} onChange={(v) => set({ by: v as JobDraft["by"] })} options={[{ value: "every", label: t("monitors.job.byEvery") }, { value: "cron", label: t("monitors.job.byCron") }]} />
        </Field>
        {value.by === "every" ? (
          <Amount label={t("monitors.job.every")} id="job-every" n={value.every} unit={value.everyUnit} units={units} onN={(every) => set({ every })} onUnit={(everyUnit) => set({ everyUnit })} />
        ) : (
          <>
            <Field label={t("monitors.job.cron")} htmlFor="job-cron">
              <TextInput id="job-cron" className="mono" value={value.cron} onChange={(e) => set({ cron: e.target.value })} required />
            </Field>
            <Field label={t("monitors.job.zone")} htmlFor="job-zone">
              <TimeZoneSelect id="job-zone" value={value.timezone} onChange={(timezone) => set({ timezone })} emptyLabel="UTC" />
            </Field>
          </>
        )}
        <Amount label={t("monitors.job.grace")} id="job-grace" n={value.grace} unit={value.graceUnit} units={units} onN={(grace) => set({ grace })} onUnit={(graceUnit) => set({ graceUnit })} />
      </div>
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" }}>{scheduleSentence(jobSchedule(value), t)}</p>
      {needsClockRoom(jobSchedule(value)) && <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: "var(--c-tx3)" }}>{t("monitors.job.clockHint")}</p>}
    </div>
  );
}

function Amount({ label, id, n, unit, units, onN, onUnit }: { label: string; id: string; n: string; unit: Unit; units: { value: string; label: string }[]; onN: (n: string) => void; onUnit: (u: Unit) => void }) {
  const t = useT();
  return (
    <Field label={label} htmlFor={id}>
      <div style={{ display: "grid", gridTemplateColumns: "minmax(64px, 1fr) minmax(96px, 1.4fr)", gap: 6 }}>
        <TextInput id={id} type="number" min={1} step="any" value={n} onChange={(e) => onN(e.target.value)} required />
        <Select ariaLabel={t("monitors.job.unitOf", { field: label })} value={unit} onChange={(v) => onUnit(v as Unit)} options={units} />
      </div>
    </Field>
  );
}
