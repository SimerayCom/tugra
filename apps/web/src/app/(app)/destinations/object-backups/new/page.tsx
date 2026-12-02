"use client";

import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../../../lib/api";
import { useT } from "../../../../../i18n/provider";
import { PageHeader } from "../../../../../components/page-header";
import { useToast } from "../../../../../components/toast";
import { PolicyForm } from "../../../../../components/object-backups/policy-form";

export default function NewObjectBackupPage() {
  const t = useT();
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const create = useMutation({
    mutationFn: (v: { input: Parameters<typeof api.createObjectBackup>[0] }) => api.createObjectBackup(v.input),
    onSuccess: (p) => {
      qc.invalidateQueries({ queryKey: ["object-backups"] });
      toast(t("objectBackups.detail.created"), "success");
      router.push(`/destinations/object-backups/${p.id}`);
    },
    onError: (e) => toast((e as Error).message, "error"),
  });
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 800 }}>
      <PageHeader
        breadcrumb={[{ label: t("destinations.title"), href: "/destinations" }, { label: t("objectBackups.back"), href: "/destinations/object-backups" }, { label: t("objectBackups.new") }]}
        title={t("objectBackups.new")}
      />
      <PolicyForm busy={create.isPending} onSubmit={(input, appId) => create.mutate({ input: { ...input, appId } })} />
    </div>
  );
}
