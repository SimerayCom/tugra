"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { usableDestinations } from "../../lib/destinations";
import { formatBytes } from "../../lib/import";
import { formatMedium } from "../../lib/format-time";
import type { ObserveInput, ObserveSettings } from "../../lib/observe";
import type { Application } from "../../lib/types";
import { CopyBtn } from "../copy-row";
import { Field, NumberInput, Select, useFieldId } from "../form";
import { useToast } from "../toast";
import { Btn, SectionCard } from "../ui";

const small = { margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 } as const;
const text = { margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.55 } as const;

/** Turning collecting on, and where the data goes and for how long. */
export function ObserveSetup({ app, settings }: { app: Application; settings: ObserveSettings }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const [destinationId, setDestinationId] = useState(settings.destinationId ?? "");
  const [days, setDays] = useState(String(settings.retentionDays));
  const [mb, setMb] = useState(String(settings.maxMb));
  const ids = { destination: useFieldId("obs-dest"), days: useFieldId("obs-days"), mb: useFieldId("obs-mb") };
  const all = useQuery({ queryKey: ["destinations"], queryFn: () => api.listDestinations() });
  const buckets = usableDestinations(all.data ?? [], app.teamId).filter((d) => d.type === "S3");
  const daysOk = Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 90;
  const mbOk = Number.isInteger(Number(mb)) && Number(mb) >= 50 && Number(mb) <= 102_400;
  const save = useMutation({
    mutationFn: (enabled: boolean) => {
      // turning it off never waits for a valid form, and works after the destination was deleted
      const input: ObserveInput = enabled
        ? { enabled, destinationId, retentionDays: Number(days), maxMb: Number(mb) }
        : { enabled, retentionDays: settings.retentionDays, maxMb: settings.maxMb };
      return api.setObserve(app.id, input);
    },
    onSuccess: (view) => {
      if (view.enabled && !settings.enabled) toast(t("observe.turnedOn"), "success");
      else toast(t(view.enabled ? "observe.saved" : "observe.turnedOff"), "success");
      qc.setQueryData(["observe", app.id], view);
    },
  });
  const changed = destinationId !== (settings.destinationId ?? "") || days !== String(settings.retentionDays) || mb !== String(settings.maxMb);
  const ready = destinationId !== "" && daysOk && mbOk && settings.endpoint !== null;

  return (
    <SectionCard title={t(settings.enabled ? "observe.settingsTitle" : "observe.offTitle")} desc={settings.enabled ? undefined : t("observe.offDesc")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {settings.endpoint === null && <p role="alert" style={{ ...text, color: "var(--c-am)" }}>{t("observe.noHubUrl")}</p>}
        <Field label={t("observe.destination")} htmlFor={ids.destination} hint={t("observe.destinationHint")}>
          <Select
            id={ids.destination}
            value={buckets.some((d) => d.id === destinationId) ? destinationId : ""}
            onChange={setDestinationId}
            disabled={!all.data}
            options={buckets.map((d) => ({ value: d.id, label: `${d.name} (${d.s3Bucket ?? "S3"})` }))}
          />
        </Field>
        {all.data && !buckets.length && (
          <p style={small}>{t("observe.noBucket")} <Link href="/destinations" className="tg-link">{t("observe.addBucket")}</Link></p>
        )}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 14 }}>
          <Field label={t("observe.days")} htmlFor={ids.days} error={daysOk ? undefined : t("observe.daysRange")} style={{ flex: "1 1 160px" }}>
            <NumberInput id={ids.days} min={1} max={90} value={days} onChange={(e) => setDays(e.target.value)} />
          </Field>
          <Field label={t("observe.maxMb")} htmlFor={ids.mb} error={mbOk ? undefined : t("observe.maxMbRange")} style={{ flex: "1 1 160px" }}>
            <NumberInput id={ids.mb} min={50} max={102400} value={mb} onChange={(e) => setMb(e.target.value)} />
          </Field>
        </div>
        <p style={small}>{t("observe.limitNote")}</p>
        {save.isError && <p role="alert" style={{ ...text, color: "var(--c-r)", overflowWrap: "anywhere" }}>{save.error.message}</p>}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <Btn loading={save.isPending && save.variables} disabled={save.isPending || !ready || (settings.enabled && !changed)} onClick={() => save.mutate(true)}>
            {t(settings.enabled ? "observe.save" : "observe.turnOn")}
          </Btn>
          {settings.enabled && (
            <Btn variant="ghost" loading={save.isPending && !save.variables} disabled={save.isPending} onClick={() => save.mutate(false)}>{t("observe.turnOff")}</Btn>
          )}
        </div>
      </div>
    </SectionCard>
  );
}

/** How much is stored, whether data arrives, and what an app needs to send it. */
export function ObserveStatus({ app, settings }: { app: Application; settings: ObserveSettings }) {
  const t = useT();
  const percent = Math.min(100, Math.round((settings.storedBytes / (settings.maxMb * 1024 * 1024)) * 100));
  return (
    <SectionCard title={t("observe.storageTitle")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <p style={text}>{t("observe.used", { used: formatBytes(settings.storedBytes), max: formatBytes(settings.maxMb * 1024 * 1024), name: settings.destinationName ?? "?" })}</p>
        <div role="meter" aria-label={t("observe.storageTitle")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} style={{ height: 6, borderRadius: 3, background: "var(--c-el)", overflow: "hidden" }}>
          <div style={{ width: `${percent}%`, height: "100%", background: percent >= 90 ? "var(--c-am)" : "var(--c-a)" }} />
        </div>
        <p style={small}>
          {settings.oldestAt && <>{t("observe.oldest", { time: formatMedium(settings.oldestAt) })} </>}
          {settings.lastAt ? t("observe.last", { time: formatMedium(settings.lastAt) }) : t("observe.never")}
        </p>
        <ObserveError settings={settings} />
        <ObserveVariables app={app} />
      </div>
    </SectionCard>
  );
}

/** The hub neither deletes nor stores data of the app until the settings are saved again. */
export function ObserveHold({ settings }: { settings: ObserveSettings }) {
  const t = useT();
  if (!settings.onHold) return null;
  return (
    <div role="alert" style={{ padding: 12, border: "1px solid var(--c-am)", borderRadius: "var(--r1)" }}>
      <p style={text}>{t(`observe.hold_${settings.onHold}`, { used: formatBytes(settings.storedBytes) })}</p>
    </div>
  );
}

export function ObserveError({ settings }: { settings: ObserveSettings }) {
  const t = useT();
  if (!settings.enabled || !settings.error) return null;
  return (
    <p role="alert" style={{ ...text, color: "var(--c-r)", overflowWrap: "anywhere" }}>
      {t("observe.storeError", { error: settings.error })}
      {settings.retry && ` ${t(`observe.retry_${settings.retry.why}`, { time: formatMedium(settings.retry.at) })}`}
    </p>
  );
}

/** The variables an SDK reads: a deploy sets them, a compose file has to pass them on. Read only when asked for, since they hold the token. */
export function ObserveVariables({ app }: { app: Application }) {
  const t = useT();
  const toast = useToast();
  const [asked, setAsked] = useState(false);
  const qc = useQueryClient();
  const env = useQuery({ queryKey: ["observe-env", app.id], queryFn: () => api.getObserveEnv(app.id), enabled: asked, gcTime: 0 });
  const rotate = useMutation({
    mutationFn: () => api.rotateObserveToken(app.id),
    onSuccess: () => {
      toast(t("observe.rotated"), "success");
      void qc.invalidateQueries({ queryKey: ["observe-env", app.id] });
    },
  });
  const lines = env.data ? Object.entries(env.data.env).map(([k, v]) => `${k}=${v}`).join("\n") : "";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <p style={small}>{t(app.source === "COMPOSE" ? "observe.composeNote" : "observe.envNote")}</p>
      {env.isError && <p role="alert" style={{ ...text, color: "var(--c-r)", overflowWrap: "anywhere" }}>{env.error.message}</p>}
      {asked && lines && <pre className="mono" style={{ margin: 0, padding: 10, fontSize: 12, background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", overflowX: "auto" }}>{lines}</pre>}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <Btn variant="ghost" loading={asked && env.isFetching} aria-expanded={asked} onClick={() => setAsked((v) => !v)}>{t(asked ? "observe.hideEnv" : "observe.showEnv")}</Btn>
        {asked && lines && <CopyBtn text={lines} />}
        {asked && lines && <Btn variant="ghost" loading={rotate.isPending} title={t("observe.rotateHint")} onClick={() => rotate.mutate()}>{t("observe.rotate")}</Btn>}
      </div>
      {asked && lines && <p style={small}>{t("observe.rotateHint")}</p>}
    </div>
  );
}
