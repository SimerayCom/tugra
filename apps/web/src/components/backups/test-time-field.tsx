"use client";

import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useT } from "../../i18n/provider";
import { TEST_MIN_HOURS, testTimeFields, type TestFrequency, type TestTime } from "../../lib/restore-tests";
import { Field, NumberInput, Select, TextInput } from "../form";

const WEEKDAYS = ["1", "2", "3", "4", "5", "6", "0"];

/** How often and when restore tests (or, with `minHours`, backups) run. `autoLabel` names what happens when nothing is set here. */
export function TestTimeField({ value, onChange, autoLabel, allowHours = false, minHours = TEST_MIN_HOURS, disabled }: { value: TestTime; onChange: (v: TestTime) => void; autoLabel: string; allowHours?: boolean; minHours?: number; disabled?: boolean }) {
  const t = useT();
  const set = (p: Partial<TestTime>) => onChange({ ...value, ...p });
  const kinds: TestFrequency[] = ["auto", "daily", "weekly", "monthly", ...(allowHours || value.frequency === "hours" ? (["hours"] as const) : []), "custom"];
  const timed = value.frequency === "daily" || value.frequency === "weekly" || value.frequency === "monthly";
  const fields = testTimeFields(value, minHours);
  // the hub reads the time in its own zone and says when it will really run
  const { data: preview } = useQuery({
    queryKey: ["cronPreview", fields?.cron],
    queryFn: () => api.previewSchedule(fields!.cron!, 1),
    enabled: !!fields?.cron,
    staleTime: 60_000,
    retry: false,
  });
  // backups have no shortest gap of their own
  const tooOften = minHours > 1 && !!preview?.valid && preview.minGapSeconds != null && preview.minGapSeconds < minHours * 3600;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
        <Field label={t("restoreTests.frequency")} style={{ flex: "1 1 220px", minWidth: 0 }}>
          <Select value={value.frequency} disabled={disabled} onChange={(f) => set({ frequency: f as TestFrequency })} options={kinds.map((k) => ({ value: k, label: k === "auto" ? autoLabel : t(`restoreTests.every.${k}`) }))} />
        </Field>
        {value.frequency === "weekly" && (
          <Field label={t("restoreTests.weekday")} style={{ flex: "1 1 140px", minWidth: 0 }}>
            <Select value={value.weekday} disabled={disabled} onChange={(weekday) => set({ weekday })} options={WEEKDAYS.map((d) => ({ value: d, label: t(`restoreTests.day.${d}`) }))} />
          </Field>
        )}
        {timed && (
          <Field label={t("restoreTests.time")} style={{ flex: "1 1 120px", minWidth: 0 }}>
            <TextInput type="time" value={value.time} disabled={disabled} onChange={(e) => set({ time: e.target.value })} />
          </Field>
        )}
        {value.frequency === "hours" && (
          <Field label={t("restoreTests.hours")} hint={t("restoreTests.hoursHint", { n: minHours })} style={{ flex: "1 1 120px", minWidth: 0 }}>
            <NumberInput min={minHours} max={720} value={value.hours} disabled={disabled} onChange={(e) => set({ hours: e.target.value })} />
          </Field>
        )}
        {value.frequency === "custom" && (
          <Field label={t("restoreTests.cron")} style={{ flex: "1 1 160px", minWidth: 0 }}>
            <TextInput mono value={value.cron} disabled={disabled} onChange={(e) => set({ cron: e.target.value })} placeholder="0 3 * * 0" spellCheck={false} />
          </Field>
        )}
      </div>
      {fields?.cron && preview && !preview.valid && <span role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{t("backups.cronInvalid")}</span>}
      {tooOften && <span role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{t("restoreTests.tooOften", { n: minHours })}</span>}
      {fields?.cron && preview?.valid && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("restoreTests.hubZone", { tz: preview.timezone })}</span>}
    </div>
  );
}
