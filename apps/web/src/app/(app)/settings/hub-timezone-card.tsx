"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { useT } from "../../../i18n/provider";
import { Card } from "../../../components/ui";
import { TimeZoneSelect } from "../../../components/time-zone-select";
import { useToast } from "../../../components/toast";

/**
 * Owner-only: the time zone every user sees times in unless they picked their own (Settings → Appearance). It is
 * filled in at first run from the owner's browser; this card changes it later. Returns null for non-owners (the hub
 * enforces the same).
 */
export function HubTimeZoneCard() {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const { user, reload } = useAuth();
  const isOwner = !!user?.isInstanceOwner;
  const { data } = useQuery({
    queryKey: ["instanceSettings"],
    queryFn: () => api.getInstanceSettings(),
    enabled: isOwner,
    refetchOnWindowFocus: false,
  });
  const save = useMutation({
    mutationFn: (zone: string) => api.updateInstanceSettings({ defaultTimezone: zone === "" ? null : zone }),
    onSuccess: async () => {
      qc.invalidateQueries({ queryKey: ["instanceSettings"] });
      await reload(); // the panel's own zone may follow the hub default
      toast(t("settings.hubTimeZoneSaved"), "success");
    },
  });
  if (!isOwner) return null;
  return (
    <Card style={{ padding: 18 }}>
      <label htmlFor="hub-timezone" style={{ display: "block", fontWeight: 600, marginBottom: 2 }}>{t("settings.hubTimeZone")}</label>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 14px" }}>{t("settings.hubTimeZoneDesc")}</p>
      <TimeZoneSelect
        id="hub-timezone"
        value={data?.defaultTimezone ?? ""}
        onChange={(z) => save.mutate(z)}
        emptyLabel={t("settings.hubTimeZoneNone")}
        disabled={!data || save.isPending}
      />
    </Card>
  );
}
