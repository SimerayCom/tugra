"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useT } from "../i18n/provider";
import { Checkbox, useSaveFeedback } from "./form";
import { useConfirm } from "./confirm";
import { SectionCard } from "./ui";

/**
 * The instance owner's per-app grant for the app's own `traefik.*` labels (in its Docker options or its compose file). Owner only:
 * such a label can route any hostname on the shared proxy (the hub re-checks session + owner; this is a render gate). Shown inside the
 * Docker options card of a classic app and as its own small card under a compose app's file.
 */
export function ProxyLabelsToggle({ id, allow, framed = false }: { id: string; allow: boolean; framed?: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const feedback = useSaveFeedback("apps.saved");
  const { user } = useAuth();
  const confirm = useConfirm();
  const toggle = useMutation({
    mutationFn: (next: boolean) => api.setAppAllowProxyLabels(id, next),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    ...feedback,
  });
  if (!user?.isInstanceOwner) return null;
  const onToggle = async (next: boolean) => {
    if (next && !(await confirm({ title: t("apps.proxyLabelsConfirmTitle"), body: t("apps.proxyLabelsConfirmBody"), danger: true }))) return;
    toggle.mutate(next);
  };
  const body = (
    <>
      <div style={{ marginBottom: allow ? 6 : 10 }}>
        <Checkbox checked={allow} disabled={toggle.isPending} onChange={onToggle} label={t("apps.proxyLabelsToggle")} />
      </div>
      {allow && <p role="alert" style={{ fontSize: 12, color: "var(--c-r)", margin: "0 0 12px", lineHeight: 1.5 }}>{t("apps.proxyLabelsHint")}</p>}
    </>
  );
  return framed ? <SectionCard title={t("apps.proxyLabelsTitle")}>{body}</SectionCard> : body;
}
