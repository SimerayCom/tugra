"use client";

import { useT } from "../i18n/provider";
import { Field, Select, TextInput } from "./form";
import { Btn } from "./ui";

export interface EscalationStep {
  channelId: string;
  afterMin: number;
}
/** As it is typed: the minutes can be empty while they are edited. */
export interface StepDraft {
  channelId: string;
  after: string;
}

export const MAX_STEPS = 5;
export const stepDrafts = (steps: EscalationStep[] | undefined): StepDraft[] => (steps ?? []).map((s) => ({ channelId: s.channelId, after: String(s.afterMin) }));
export const stepInput = (drafts: StepDraft[]): EscalationStep[] => drafts.map((d) => ({ channelId: d.channelId, afterMin: Math.min(7 * 24 * 60, Math.max(1, Math.round(Number(d.after) || 1))) }));

/** Who else is told while nobody takes an outage, or what `title` speaks of, and after how long. */
export function EscalationSteps({ channels, value, onChange, title }: { channels: { id: string; name: string }[]; value: StepDraft[]; onChange: (v: StepDraft[]) => void; title?: string }) {
  const t = useT();
  const free = channels.filter((c) => !value.some((s) => s.channelId === c.id));
  const set = (i: number, p: Partial<StepDraft>) => onChange(value.map((s, j) => (j === i ? { ...s, ...p } : s)));
  return (
    <fieldset style={{ border: 0, margin: 0, padding: 0, display: "grid", gap: 10 }}>
      <legend style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", padding: 0, marginBottom: 6 }}>{title ?? t("monitors.escalation.title")}</legend>
      <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: "var(--c-tx3)" }}>{t("monitors.escalation.hint")}</p>
      {value.map((s, i) => (
        <div key={s.channelId} style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "end" }}>
          <Field label={t("monitors.escalation.after")} htmlFor={`step-${i}`} style={{ flex: "1 1 110px" }}>
            <TextInput id={`step-${i}`} type="number" min={1} max={7 * 24 * 60} value={s.after} onChange={(e) => set(i, { after: e.target.value })} required />
          </Field>
          <Field label={t("monitors.escalation.channel")} style={{ flex: "2 1 180px" }}>
            <Select value={s.channelId} onChange={(channelId) => set(i, { channelId })} options={channels.filter((c) => c.id === s.channelId || free.includes(c)).map((c) => ({ value: c.id, label: c.name }))} />
          </Field>
          <Btn variant="ghost" onClick={() => onChange(value.filter((_, j) => j !== i))}>{t("monitors.escalation.remove")}</Btn>
        </div>
      ))}
      {free.length > 0 && value.length < MAX_STEPS && (
        <div>
          <Btn variant="ghost" onClick={() => onChange([...value, { channelId: free[0].id, after: String((Number(value.at(-1)?.after) || 0) + 15) }])}>{t("monitors.escalation.add")}</Btn>
        </div>
      )}
    </fieldset>
  );
}
