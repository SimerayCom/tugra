"use client";

import { useT } from "../i18n/provider";
import { Field, TextInput } from "./form";

/**
 * Recovery checks input shared by the create and edit forms, so the same text is treated the same way in both:
 * no native min/max/step validation (which would block a submit in one form only); the value is clamped to a whole
 * number 1..10 by `clampRecoveryChecks` when it is sent.
 */
export function RecoveryChecksField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useT();
  return (
    <Field label={t("monitors.recoveryChecks")} hint={t("monitors.recoveryChecksHint")}>
      <TextInput type="number" inputMode="numeric" step="any" value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}
