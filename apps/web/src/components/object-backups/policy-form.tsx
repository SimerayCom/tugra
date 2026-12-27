"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useT } from "../../i18n/provider";
import { Btn, SectionCard } from "../ui";
import { Checkbox, Field, Select, TextInput } from "../form";
import { BlockedNote } from "../cta-parts";
import { serverBlock } from "../../lib/cta-readiness";
import { emptyForm, formFromPolicy, formProblems, toInput, usableObjectDestinations, type PolicyFormState } from "../../lib/object-backup";
import type { ObkPolicyView } from "../../lib/types";

type Input = ReturnType<typeof toInput>;

/**
 * Create / edit form of one object-backup policy (a page, never a modal): pick the MinIO app (buckets are loaded from the source),
 * the encrypted backup storage and the separate target bucket, then the schedule and the speed limit. One primary button.
 * It never holds a credential: the MinIO root credentials are read by the hub from the app's environment.
 */
export function PolicyForm({ initial, busy, onSubmit }: { initial?: ObkPolicyView; busy: boolean; onSubmit: (input: Input, appId: string) => void }) {
  const t = useT();
  const editing = !!initial;
  const [f, setF] = useState<PolicyFormState>(initial ? formFromPolicy(initial) : emptyForm());
  const [touched, setTouched] = useState(false);
  const set = (patch: Partial<PolicyFormState>) => setF((cur) => ({ ...cur, ...patch }));

  const { data: sources = [] } = useQuery({ queryKey: ["object-backup-sources"], queryFn: () => api.listObjectBackupSources(), enabled: !editing });
  const { data: destinations = [] } = useQuery({ queryKey: ["destinations"], queryFn: () => api.listDestinations() });
  const { data: servers = [] } = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers() });

  const app = sources.find((s) => s.appId === f.appId);
  const teamId = editing ? initial!.teamId : app?.teamId;
  const choices = useMemo(() => usableObjectDestinations(destinations, teamId), [destinations, teamId]);
  const serverId = editing ? initial!.serverId : app?.serverId;
  const server = servers.find((s) => s.id === serverId);
  const block = server ? serverBlock(server, ["backup"]) : null;
  const problems = formProblems(f, editing);
  const ready = Object.keys(problems).length === 0 && !block;

  const probe = useMutation({
    mutationFn: () => api.listObjectBackupSourceBuckets({ appId: editing ? (initial!.appId ?? "") : f.appId, sourcePort: Number(f.sourcePort) || 9000, sourceService: f.sourceService || null }),
  });
  const found = probe.data?.reachable ? probe.data.buckets : null;
  const toggle = (b: string) => set({ buckets: f.buckets.includes(b) ? f.buckets.filter((x) => x !== b) : [...f.buckets, b].sort() });
  const canProbe = (editing || !!f.appId) && !problems.port;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setTouched(true);
        if (ready) onSubmit(toInput(f), f.appId);
      }}
      style={{ display: "flex", flexDirection: "column", gap: 16, maxWidth: 760 }}
      noValidate
    >
      <SectionCard title={t("objectBackups.form.sourceTitle")} desc={t("objectBackups.form.sourceHint")} style={{ padding: 20, marginBottom: 0 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
          <Field label={t("objectBackups.form.nameLabel")} htmlFor="ob-name" hint={t("objectBackups.form.nameHint")} error={touched && problems.name ? t("objectBackups.form.required") : undefined}>
            <TextInput id="ob-name" value={f.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} required />
          </Field>
          {editing ? (
            <Field label={t("objectBackups.form.app")} hint={t("objectBackups.form.sourceLocked")}>
              <TextInput value={[initial!.appName, initial!.serverName].filter(Boolean).join(" · ")} readOnly aria-label={t("objectBackups.form.app")} />
            </Field>
          ) : (
            <Field label={t("objectBackups.form.app")} htmlFor="ob-app" hint={sources.length === 0 ? t("objectBackups.form.noApps") : undefined} error={touched && problems.appId ? t("objectBackups.form.required") : undefined}>
              <Select id="ob-app" value={f.appId} onChange={(v) => { set({ appId: v, sourceService: "", buckets: [] }); probe.reset(); }} placeholder={t("objectBackups.form.appPlaceholder")} options={sources.map((s) => ({ value: s.appId, label: s.serverName ? `${s.appName} (${s.serverName})` : s.appName }))} />
            </Field>
          )}
          {!editing && app && app.services.length > 1 && (
            <Field label={t("objectBackups.form.service")} htmlFor="ob-service">
              <Select id="ob-service" value={f.sourceService} onChange={(v) => set({ sourceService: v })} options={[{ value: "", label: t("objectBackups.form.serviceAuto") }, ...app.services.map((s) => ({ value: s, label: s }))]} />
            </Field>
          )}
          <Field label={t("objectBackups.form.port")} htmlFor="ob-port" hint={t("objectBackups.form.portHint")} error={touched && problems.port ? t("objectBackups.form.invalidPort") : undefined}>
            <TextInput id="ob-port" inputMode="numeric" value={f.sourcePort} onChange={(e) => set({ sourcePort: e.target.value.replace(/\D/g, "") })} />
          </Field>
        </div>
        {block && <BlockedNote block={block} serverId={serverId ?? ""} style={{ display: "block", marginTop: 8 }} />}

        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", marginBottom: 4 }}>{t("objectBackups.form.bucketsTitle")}</div>
          <p style={{ margin: "0 0 8px", fontSize: 12, color: "var(--c-tx3)" }}>{t("objectBackups.form.bucketsHint")}</p>
          <Btn variant="ghost" disabled={!canProbe || !!block} loading={probe.isPending} onClick={() => probe.mutate()}>
            {probe.isPending ? t("objectBackups.form.loading") : t("objectBackups.form.loadBuckets")}
          </Btn>
          {probe.data && !probe.data.reachable && (
            <p role="alert" style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-r)" }}>{t("objectBackups.bucketsProbe.unreachable", { reason: probe.data.error ?? "unknown" })}</p>
          )}
          {probe.isError && <p role="alert" style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-r)" }}>{(probe.error as Error).message}</p>}
          {found && found.length === 0 && <p style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-tx3)" }}>{t("objectBackups.form.bucketsEmpty")}</p>}
          {found && found.length > 0 && (
            <div data-testid="ob-bucket-list" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 6, marginTop: 10 }}>
              {found.map((b) => (
                <Checkbox key={b} checked={f.buckets.includes(b)} onChange={() => toggle(b)} label={<span className="mono" style={{ wordBreak: "break-all" }}>{b}</span>} />
              ))}
            </div>
          )}
          {!found && f.buckets.length > 0 && (
            <p className="mono" style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-tx2)", wordBreak: "break-all" }}>{f.buckets.join(", ")}</p>
          )}
          <p style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-tx3)" }}>{f.buckets.length > 0 ? t("objectBackups.form.bucketsSelected", { n: f.buckets.length }) : t("objectBackups.list.allBuckets")}</p>
        </div>
      </SectionCard>

      <SectionCard title={t("objectBackups.form.destinationTitle")} desc={t("objectBackups.form.destinationHint")} style={{ padding: 20, marginBottom: 0 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
          <Field label={t("objectBackups.form.destination")} htmlFor="ob-dest" hint={choices.length === 0 ? t("objectBackups.form.noDestinations") : undefined} error={touched && problems.destination ? t("objectBackups.form.required") : undefined}>
            <Select id="ob-dest" value={f.destinationId} onChange={(v) => set({ destinationId: v })} placeholder={t("objectBackups.form.destinationPlaceholder")} options={choices.map((d) => ({ value: d.id, label: d.name }))} />
          </Field>
          <Field label={t("objectBackups.form.targetBucket")} htmlFor="ob-bucket" hint={t("objectBackups.form.targetBucketHint")} error={touched && problems.targetBucket ? t("objectBackups.form.invalidBucket") : undefined}>
            <TextInput id="ob-bucket" mono value={f.targetBucket} autoComplete="off" spellCheck={false} onChange={(e) => set({ targetBucket: e.target.value.toLowerCase() })} />
          </Field>
          <Field label={t("objectBackups.form.targetPrefix")} htmlFor="ob-prefix" hint={t("objectBackups.form.targetPrefixHint")}>
            <TextInput id="ob-prefix" mono value={f.targetPrefix} autoComplete="off" spellCheck={false} onChange={(e) => set({ targetPrefix: e.target.value })} />
          </Field>
        </div>
        {choices.length === 0 && (
          <p style={{ margin: "8px 0 0", fontSize: 12 }}>
            <Link href="/destinations" className="tg-textlink" style={{ color: "var(--c-lapis)" }}>{t("objectBackups.form.addDestination")}</Link>
          </p>
        )}
      </SectionCard>

      <SectionCard title={t("objectBackups.form.scheduleTitle")} style={{ padding: 20, marginBottom: 0 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
          <Field label={t("objectBackups.form.cron")} htmlFor="ob-cron" hint={t("objectBackups.form.cronHint")} error={touched && problems.cron ? t("objectBackups.form.invalidCron") : undefined}>
            <TextInput id="ob-cron" mono value={f.cron} autoComplete="off" spellCheck={false} onChange={(e) => set({ cron: e.target.value })} />
          </Field>
          <Field label={t("objectBackups.form.limit")} htmlFor="ob-limit" hint={t("objectBackups.form.limitHint")} error={touched && problems.limit ? t("objectBackups.form.invalidLimit") : undefined}>
            <TextInput id="ob-limit" inputMode="numeric" value={f.limit} onChange={(e) => set({ limit: e.target.value.replace(/\D/g, "") })} />
          </Field>
        </div>
        <div style={{ marginTop: 12 }}>
          <Checkbox checked={f.enabled} onChange={(v) => set({ enabled: v })} label={t("objectBackups.form.enabled")} />
        </div>
      </SectionCard>

      <div>
        <Btn type="submit" disabled={!ready} loading={busy}>
          {editing ? (busy ? t("objectBackups.form.saving") : t("objectBackups.form.save")) : busy ? t("objectBackups.form.creating") : t("objectBackups.form.create")}
        </Btn>
      </div>
    </form>
  );
}
