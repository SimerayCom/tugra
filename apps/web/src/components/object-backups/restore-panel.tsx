"use client";

import { useState } from "react";
import { useT } from "../../i18n/provider";
import { Btn, SectionCard } from "../ui";
import { Checkbox, Field, Select, TextInput } from "../form";
import { defaultRestoreTarget, isBucketName } from "../../lib/object-backup";
import type { ObkRestoreInput } from "../../lib/types";

/**
 * Restore one backed-up bucket (or a folder of it) into a bucket of the same MinIO. A page section, not a modal: the operator
 * picks the bucket, types the TARGET bucket's name to confirm, and overwriting stays off unless it is ticked explicitly.
 */
export function RestorePanel({ buckets, busy, disabled, onRestore }: { buckets: string[]; busy: boolean; disabled: boolean; onRestore: (input: ObkRestoreInput) => void }) {
  const t = useT();
  const [bucket, setBucket] = useState(buckets.length === 1 ? buckets[0] : "");
  const [target, setTarget] = useState(buckets.length === 1 ? defaultRestoreTarget(buckets[0]) : "");
  const [prefix, setPrefix] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [confirm, setConfirm] = useState("");
  const pick = (b: string) => {
    setBucket(b);
    setTarget(b ? defaultRestoreTarget(b) : "");
    setConfirm("");
  };
  const ready = !disabled && !!bucket && isBucketName(target) && confirm === target;
  return (
    <SectionCard title={t("objectBackups.restore.title")} desc={t("objectBackups.restore.body")} style={{ padding: 16, marginBottom: 0 }}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) onRestore({ bucket, targetBucket: target, ...(prefix ? { prefix } : {}), overwrite, confirm });
        }}
        style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 560 }}
      >
        <Field label={t("objectBackups.restore.bucket")} htmlFor="ob-rs-bucket">
          <Select id="ob-rs-bucket" value={bucket} onChange={pick} placeholder={t("objectBackups.restore.bucketPlaceholder")} options={buckets.map((b) => ({ value: b, label: b }))} />
        </Field>
        <Field label={t("objectBackups.restore.target")} htmlFor="ob-rs-target" hint={t("objectBackups.restore.targetHint")}>
          <TextInput id="ob-rs-target" mono value={target} autoComplete="off" spellCheck={false} onChange={(e) => { setTarget(e.target.value.toLowerCase()); setConfirm(""); }} />
        </Field>
        <Field label={t("objectBackups.restore.prefix")} htmlFor="ob-rs-prefix">
          <TextInput id="ob-rs-prefix" mono value={prefix} autoComplete="off" spellCheck={false} onChange={(e) => setPrefix(e.target.value)} />
        </Field>
        <Checkbox checked={overwrite} onChange={setOverwrite} label={t("objectBackups.restore.overwrite")} />
        <Field label={t("objectBackups.restore.confirmLabel")} htmlFor="ob-rs-confirm" hint={target ? t("objectBackups.restore.confirmHint", { name: target }) : undefined}>
          <TextInput id="ob-rs-confirm" mono value={confirm} autoComplete="off" spellCheck={false} onChange={(e) => setConfirm(e.target.value)} />
        </Field>
        <p style={{ margin: 0, fontSize: 11, color: "var(--c-tx3)" }}>{t("objectBackups.restore.limits")}</p>
        <div>
          <Btn type="submit" variant={overwrite ? "danger" : "primary"} disabled={!ready} loading={busy}>
            {busy ? t("objectBackups.restore.submitting") : t("objectBackups.restore.submit")}
          </Btn>
        </div>
      </form>
    </SectionCard>
  );
}
