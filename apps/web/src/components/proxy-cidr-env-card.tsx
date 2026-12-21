"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { Checkbox, ConfigCard, useSaveFeedback } from "./form";

/**
 * Opt-in: give the container TUGRA_PROXY_CIDR, the proxy's address, for the app's trusted-proxy setting (Laravel TRUSTED_PROXIES,
 * Express "trust proxy"). Off by default; applies at the next deploy. Single-container apps only.
 */
export function ProxyCidrEnvCard({ id, enabled, disabledReason }: { id: string; enabled: boolean; disabledReason?: string | null }) {
  const t = useT();
  const qc = useQueryClient();
  const feedback = useSaveFeedback("apps.saved");
  const [on, setOn] = useState(enabled);
  const save = useMutation({
    mutationFn: () => api.setAppProxyCidrEnv(id, on),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    ...feedback,
  });
  return (
    <ConfigCard title={t("apps.proxyCidrTitle")} desc={t("apps.proxyCidrDesc")} dirty={on !== enabled} saving={save.isPending} onSave={() => save.mutate()} saveDisabled={!!disabledReason}>
      {disabledReason ? (
        <p style={{ fontSize: 13, color: "var(--c-tx3)", margin: 0 }}>{disabledReason}</p>
      ) : (
        <Checkbox checked={on} onChange={setOn} label={t("apps.proxyCidrEnable")} />
      )}
    </ConfigCard>
  );
}
