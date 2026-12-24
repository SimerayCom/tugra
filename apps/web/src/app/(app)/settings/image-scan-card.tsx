"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Checkbox } from "../../../components/form";
import { useToast } from "../../../components/toast";
import { Card } from "../../../components/ui";
import { useT } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { relativeTime } from "../../../lib/fleet";

/** Owner-only switch for the image vulnerability scan, with what it downloads and when it last did. */
export function ImageScanCard() {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const { user } = useAuth();
  const isOwner = !!user?.isInstanceOwner;
  const { data } = useQuery({ queryKey: ["image-scan", "settings"], queryFn: () => api.getImageScanSettings(), enabled: isOwner, refetchOnWindowFocus: false });
  const save = useMutation({
    mutationFn: (enabled: boolean) => api.setImageScan(enabled),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["image-scan"] });
      qc.setQueryData(["image-scan", "settings"], r);
      toast(t(r.enabled ? "imageScan.settingsOn" : "imageScan.settingsOff"), "success");
    },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("imageScan.settingsFailed"), "error"),
  });
  if (!isOwner) return null;
  return (
    <Card style={{ padding: 18 }}>
      <div style={{ fontWeight: 600, marginBottom: 2 }}>{t("imageScan.settingsTitle")}</div>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 14px" }}>{t("imageScan.settingsDesc")}</p>
      <Checkbox checked={!!data?.enabled} disabled={!data || save.isPending} onChange={(v) => save.mutate(v)} label={t("imageScan.settingsSwitch")} />
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "10px 0 0" }}>{t(data?.enabled ? "imageScan.settingsOffNote" : "imageScan.settingsPrivacy")}</p>
      {data?.enabled && data.feeds.length > 0 && (
        <ul style={{ listStyle: "none", margin: "10px 0 0", padding: 0, fontSize: 12, color: "var(--c-tx3)" }}>
          {data.feeds.map((f) => (
            <li key={f.id}>
              {f.fetchedAt ? t("imageScan.feedLine", { id: f.id, n: f.records, when: relativeTime(f.fetchedAt) }) : t("imageScan.feedNever", { id: f.id })}
              {f.error && <div style={{ color: "var(--c-am)" }}>{t("imageScan.feedError", { id: f.id, reason: t(`imageScan.feedErr_${f.error}`) })}</div>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
