"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Checkbox } from "../../../components/form";
import { useToast } from "../../../components/toast";
import { Card } from "../../../components/ui";
import { useT } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";

/** Owner-only switch for test runs. Off by default. */
export function TestRunsCard() {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const { user } = useAuth();
  const isOwner = !!user?.isInstanceOwner;
  const { data } = useQuery({ queryKey: ["test-engine", "settings"], queryFn: () => api.getTestEngine(), enabled: isOwner, refetchOnWindowFocus: false });
  const save = useMutation({
    mutationFn: (enabled: boolean) => api.setTestEngine(enabled),
    onSuccess: (r) => {
      qc.setQueryData(["test-engine", "settings"], r);
      void qc.invalidateQueries({ queryKey: ["test-runs"] });
      toast(t(r.enabled ? "testRuns.settingsOn" : "testRuns.settingsOff"), "success");
    },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("testRuns.settingsFailed"), "error"),
  });
  if (!isOwner) return null;
  return (
    <Card style={{ padding: 18 }}>
      <div style={{ fontWeight: 600, marginBottom: 2 }}>{t("testRuns.settingsTitle")}</div>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 14px" }}>{t("testRuns.settingsDesc")}</p>
      <Checkbox checked={!!data?.enabled} disabled={!data || save.isPending} onChange={(v) => save.mutate(v)} label={t("testRuns.settingsSwitch")} />
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "10px 0 0" }}>{t("testRuns.settingsNote")}</p>
    </Card>
  );
}
