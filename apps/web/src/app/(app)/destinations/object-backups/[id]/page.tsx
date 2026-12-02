"use client";

import { useParams, useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../../../lib/api";
import { useT } from "../../../../../i18n/provider";
import { Badge, Btn, SectionCard, Spinner } from "../../../../../components/ui";
import { ErrorState } from "../../../../../components/error-state";
import { PageHeader } from "../../../../../components/page-header";
import { useToast } from "../../../../../components/toast";
import { useConfirm } from "../../../../../components/confirm";
import { PolicyForm } from "../../../../../components/object-backups/policy-form";
import { RunPanel } from "../../../../../components/object-backups/run-panel";
import { RestorePanel } from "../../../../../components/object-backups/restore-panel";
import { scheduleText } from "../../../../../components/object-backups/policy-card";
import { isRunning, statusKey } from "../../../../../lib/object-backup";
import type { ObkPolicyView, ObkRunView } from "../../../../../lib/types";

/** Poll fast while a run is going (live progress), not at all otherwise. */
const POLL_LIVE_MS = 3000;

export default function ObjectBackupPage() {
  const t = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const router = useRouter();
  const qc = useQueryClient();
  const { id } = useParams<{ id: string }>();
  const pKey = ["object-backup", id];
  const rKey = ["object-backup-runs", id];
  const { data: p, isLoading, isError, refetch } = useQuery({
    queryKey: pKey,
    queryFn: () => api.getObjectBackup(id),
    refetchInterval: (q) => (isRunning(q.state.data as ObkPolicyView | undefined) ? POLL_LIVE_MS : false),
  });
  const live = isRunning(p);
  const { data: runs = [] } = useQuery({ queryKey: rKey, queryFn: () => api.listObjectBackupRuns(id), refetchInterval: live ? POLL_LIVE_MS : false });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: pKey });
    qc.invalidateQueries({ queryKey: rKey });
    qc.invalidateQueries({ queryKey: ["object-backups"] });
  };
  const fail = (e: unknown) => toast((e as Error).message, "error");

  const run = useMutation({ mutationFn: () => api.runObjectBackup(id), onSuccess: () => { toast(t("objectBackups.detail.runStarted"), "success"); refresh(); }, onError: fail });
  const toggle = useMutation({ mutationFn: (enabled: boolean) => api.updateObjectBackup(id, { enabled }), onSuccess: refresh, onError: fail });
  const save = useMutation({ mutationFn: (input: Parameters<typeof api.updateObjectBackup>[1]) => api.updateObjectBackup(id, input), onSuccess: () => { toast(t("objectBackups.detail.saved"), "success"); refresh(); }, onError: fail });
  const restore = useMutation({ mutationFn: (input: Parameters<typeof api.restoreObjectBackup>[1]) => api.restoreObjectBackup(id, input), onSuccess: () => { toast(t("objectBackups.restore.started"), "success"); refresh(); }, onError: fail });
  const remove = useMutation({
    mutationFn: () => api.deleteObjectBackup(id),
    onSuccess: () => {
      toast(t("objectBackups.detail.deleted"), "success");
      qc.invalidateQueries({ queryKey: ["object-backups"] });
      router.push("/destinations/object-backups");
    },
    onError: fail,
  });

  if (isError && !p) return <div style={{ padding: "var(--page-pad)" }}><ErrorState onRetry={() => refetch()} /></div>;
  if (isLoading || !p) return <div style={{ padding: "var(--page-pad)" }}><Spinner /></div>;

  const latest: ObkRunView | undefined = runs[0] ?? p.latestRun ?? undefined;
  const history = runs.slice(1);
  const restoreBuckets = p.buckets.length > 0 ? p.buckets : [...new Set(runs.flatMap((r) => (r.kind === "BACKUP" ? (r.stats?.buckets ?? []).map((b) => b.bucket) : [])))].sort();
  const onDelete = async () => {
    if (await confirm({ title: t("objectBackups.detail.delete"), body: t("objectBackups.detail.deleteBody"), confirmLabel: t("objectBackups.detail.deleteConfirm"), danger: true })) remove.mutate();
  };

  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 980, display: "flex", flexDirection: "column", gap: 16 }}>
      <PageHeader
        breadcrumb={[{ label: t("destinations.title"), href: "/destinations" }, { label: t("objectBackups.back"), href: "/destinations/object-backups" }, { label: p.name }]}
        title={p.name}
        badge={<Badge tone={p.lastStatus === "SUCCESS" ? "ok" : p.lastStatus === "FAILED" ? "danger" : p.lastStatus ? "warn" : "muted"}>{t(statusKey(p.lastStatus))}</Badge>}
        actions={
          p.canWrite ? (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <Btn variant="ghost" onClick={() => toggle.mutate(!p.enabled)} loading={toggle.isPending}>{p.enabled ? t("objectBackups.detail.pause") : t("objectBackups.detail.resume")}</Btn>
              <Btn onClick={() => run.mutate()} loading={run.isPending} disabled={live}>{live ? t("objectBackups.detail.running") : t("objectBackups.detail.runNow")}</Btn>
            </div>
          ) : undefined
        }
      >
        <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)" }}>
          {[p.appName, p.serverName].filter(Boolean).join(" · ")} {"->"} {p.destinationName} / {p.targetBucket}/{p.targetPrefix} · {scheduleText(t, p.cron)} · {t("objectBackups.speed", { n: p.uploadLimitMiBps })}
        </p>
      </PageHeader>

      <SectionCard title={t("objectBackups.detail.latest")} style={{ padding: 16, marginBottom: 0 }}>
        {latest ? <RunPanel run={latest} /> : <p style={{ margin: 0, fontSize: 13, color: "var(--c-tx3)" }}>{t("objectBackups.detail.noRuns")}</p>}
        <ol style={{ margin: "14px 0 0", paddingLeft: 18, fontSize: 12, color: "var(--c-tx3)", display: "grid", gap: 2 }}>
          <li>{t("objectBackups.detail.steps.prepare")}</li>
          <li>{t("objectBackups.detail.steps.compare")}</li>
          <li>{t("objectBackups.detail.steps.upload")}</li>
          <li>{t("objectBackups.detail.steps.remove")}</li>
          <li>{t("objectBackups.detail.steps.verify")}</li>
        </ol>
        <p style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-tx3)" }}>{t("objectBackups.detail.rule30")}</p>
      </SectionCard>

      {history.length > 0 && (
        <SectionCard title={t("objectBackups.detail.runsTitle")} style={{ padding: 16, marginBottom: 0 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {history.map((r) => (
              <details key={r.id} style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 10px" }}>
                <summary style={{ cursor: "pointer", fontSize: 13 }}>
                  {t(statusKey(r.status))} · {r.kind === "RESTORE" ? t("objectBackups.detail.kind.RESTORE") : t("objectBackups.detail.kind.BACKUP")} · {r.startedAt.slice(0, 16).replace("T", " ")} UTC
                </summary>
                <div style={{ marginTop: 10 }}>
                  <RunPanel run={r} />
                </div>
              </details>
            ))}
          </div>
        </SectionCard>
      )}

      {p.canWrite && restoreBuckets.length > 0 && <RestorePanel buckets={restoreBuckets} busy={restore.isPending} disabled={live} onRestore={(input) => restore.mutate(input)} />}

      {p.canWrite && (
        <SectionCard title={t("objectBackups.detail.settings")} style={{ padding: 16, marginBottom: 0 }}>
          <PolicyForm initial={p} busy={save.isPending} onSubmit={(input) => save.mutate(input)} />
        </SectionCard>
      )}

      {p.canWrite && (
        <div>
          <Btn variant="dangerGhost" onClick={onDelete} loading={remove.isPending}>{t("objectBackups.detail.delete")}</Btn>
        </div>
      )}
    </div>
  );
}
