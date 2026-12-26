"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useT } from "../../i18n/provider";
import { formatDateTime } from "../../lib/format-time";
import { testTimeFields, testTimeFrom, type RestoreTestSetting } from "../../lib/restore-tests";
import { ErrorState } from "../error-state";
import { SkeletonTable } from "../skeleton";
import { Field, FormActions, Select } from "../form";
import { TestTimeField } from "./test-time-field";

/** One database's own choice about scheduled restore tests: follow the team, on, or off. */
export function RestoreTestSettingRow({ databaseId, lastVerified }: { databaseId: string; lastVerified: string }) {
  const t = useT();
  const { data, isError, error, refetch } = useQuery({ queryKey: ["restoreTest", databaseId], queryFn: () => api.getRestoreTest(databaseId) });
  const { data: runs } = useQuery({ queryKey: ["restoreTestRuns", databaseId], queryFn: () => api.listRestoreTestRuns(databaseId) });
  if (!data) return isError ? <ErrorState title={t("restoreTests.loadFailed")} error={error} onRetry={() => refetch()} /> : <SkeletonTable rows={1} />;
  // remount on a saved change, so the form starts from what the hub holds now
  return <Row key={`${data.mode}-${data.cron}-${data.intervalHours}`} setting={data} lastVerified={lastVerified} lastRun={runs?.[0]?.id} />;
}

function Row({ setting, lastVerified, lastRun }: { setting: RestoreTestSetting; lastVerified: string; lastRun?: string }) {
  const t = useT();
  const qc = useQueryClient();
  const own = setting.scheduleFrom === "database";
  const start = testTimeFrom(own ? setting.cron : null, own ? setting.intervalHours : null);
  const [mode, setMode] = useState(setting.mode);
  const [time, setTime] = useState(start);
  const fields = testTimeFields(time);
  const save = useMutation({
    mutationFn: () => api.setVerifyConfig(setting.databaseId, { enabled: mode === "on", mode, ...(mode === "on" ? fields! : { cron: null }) }),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: ["restoreTest", setting.databaseId] }), qc.invalidateQueries({ queryKey: ["restoreTests"] })]),
    meta: { successMessage: t("restoreTests.saved") },
  });
  const dirty = mode !== setting.mode || (mode === "on" && JSON.stringify(fields) !== JSON.stringify(testTimeFields(start)));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 14, paddingBottom: 14, borderBottom: "1px solid var(--c-bd)" }}>
      <Field label={t("restoreTests.modeLabel")} style={{ maxWidth: 320 }}>
        <Select
          value={mode}
          onChange={(m) => setMode(m as RestoreTestSetting["mode"])}
          options={[
            { value: "default", label: t(setting.teamEnabled ? "restoreTests.modeOption.defaultOn" : "restoreTests.modeOption.defaultOff") },
            { value: "on", label: t("restoreTests.modeOption.on") },
            { value: "off", label: t("restoreTests.modeOption.off") },
          ]}
        />
      </Field>
      {mode === "on" && <TestTimeField value={time} onChange={setTime} autoLabel={t("restoreTests.sameAsTeam")} allowHours />}
      <FormActions dirty={dirty} saving={save.isPending} disabled={mode === "on" && !fields} onSave={() => save.mutate()}>
        <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>
          {t("databases.lastVerified")}: {lastVerified}
          {setting.nextRun ? ` · ${t("restoreTests.nextRun", { when: formatDateTime(setting.nextRun) })}` : ""}
          {lastRun && <> · <Link href={`/databases/${setting.databaseId}/restore-tests/${lastRun}`} className="tg-link">{t("restoreTests.lastResult")}</Link></>}
        </span>
      </FormActions>
    </div>
  );
}
