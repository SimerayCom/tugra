"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { looksLikeKey, namesOf, wrongName, type ErrorSource, type UpdateErrorSource } from "../../lib/app-errors";
import { hubNow } from "../../lib/clock-skew";
import { formatNumber } from "../../lib/format";
import { formatDateTime } from "../../lib/format-time";
import { useConfirm } from "../confirm";
import { ErrorState } from "../error-state";
import { Field, NumberInput, Textarea, TextInput, useFieldId } from "../form";
import { MoreInfo } from "../help-link";
import { PageHeader } from "../page-header";
import { useToast } from "../toast";
import { Btn, EmptyState, LinkBtn, SectionCard, Spinner } from "../ui";
import { AlertSettings } from "./alerts";
import { KeyField } from "./connect-form";
import { SourceState, useMayChange } from "./source-state";

const text = { margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.55, overflowWrap: "anywhere" } as const;

export function SourceDetail({ id }: { id: string }) {
  const t = useT();
  const all = useQuery({
    queryKey: ["error-sources"],
    queryFn: () => api.listErrorSources(),
    // somebody who just connected it is waiting for the first answer
    refetchInterval: (q) => (q.state.data?.some((s) => s.id === id && s.enabled && s.appId === null && (s.state === "waiting" || reads(s))) ? 3_000 : 30_000),
  });
  // whether it is being read depends on the clock: look again after every answer, also after one that changed nothing
  void all.dataUpdatedAt;
  const source = all.data?.find((s) => s.id === id);
  if (!source) {
    return (
      <div style={{ padding: "var(--page-pad)" }}>
        {all.isError && !all.data ? <ErrorState onRetry={() => void all.refetch()} error={all.error} /> : !all.data || all.isFetching ? <Spinner /> : <EmptyState title={t("appErrors.goneTitle")} action={<Link className="tg-link" href="/errors/sources">{t("appErrors.sources")}</Link>}>{t("appErrors.sourceGone")}</EmptyState>}
      </div>
    );
  }
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 760 }}>
      <PageHeader
        breadcrumb={[{ label: t("appErrors.title"), href: "/errors" }, { label: t("appErrors.sources"), href: "/errors/sources" }, { label: source.name }]}
        title={source.name}
        badge={<SourceState source={source} />}
      />
      <Health s={source} />
      <AlertSettings key={`alerts-${source.id}`} s={source} />
      <Settings key={source.id} s={source} />
      <Remove s={source} />
    </div>
  );
}

/** How long the hub holds a source while it reads it. */
const READ_MS = 15 * 60_000;
/** Its turn has come, by the hub's clock (measured to about a second), and it is not so long ago that nobody seems to read it. */
function reads(s: ErrorSource): boolean {
  if (!s.enabled || s.appId !== null || s.nextAt === null) return false;
  const late = hubNow() - Date.parse(s.nextAt);
  return late >= -2_000 && late < READ_MS;
}

/** What it did last, what it does now, and what to do when it does not work. */
function Health({ s }: { s: ErrorSource }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const check = useMutation({
    mutationFn: () => api.checkErrorSource(s.id),
    onSuccess: (next) => {
      put(qc, next);
      toast(t(next.failure === "quota" && !reads(next) ? "appErrors.askedToWait" : "appErrors.checking"), "success");
    },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("appErrors.changeFailed"), "error"),
  });
  const mayChange = useMayChange(s);
  const reading = reads(s);
  const line = !s.enabled ? "offNote" : s.failure ? `fix.${s.failure}` : s.appId !== null ? (s.lastEventAt ? "ownNote" : "ownWaiting") : reading ? "reading" : s.state === "stale" ? "staleNote" : s.state === "waiting" ? "waitingNote" : s.state === "empty" ? "emptyNote" : "okNote";
  return (
    <SectionCard title={t("appErrors.stateLabel")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {s.enabled && s.failure && <p role="alert" style={{ ...text, color: "var(--c-r)" }}>{t(`appErrors.failure.${s.failure}`)}</p>}
        <p role="status" style={text}>{t(`appErrors.${line}`)}</p>
        {s.dropped > 0 && <p style={{ ...text, color: "var(--c-am)" }}>{t("appErrors.dropped", { n: formatNumber(s.dropped) })}</p>}
        <p style={{ ...text, fontSize: 12, color: "var(--c-tx3)" }}>
          {s.appId === null && <>{s.syncedAt ? t("appErrors.syncedAt", { time: formatDateTime(s.syncedAt) }) : t("appErrors.notSynced")} {s.enabled && s.nextAt && !reading && t("appErrors.nextAt", { time: formatDateTime(s.nextAt) })} </>}
          {s.lastEventAt && t("appErrors.lastEventAt", { time: formatDateTime(s.lastEventAt) })}
        </p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <LinkBtn href={`/errors?source=${s.id}`} variant={s.failure && mayChange ? "ghost" : "primary"}>{t("appErrors.showErrors")}</LinkBtn>
          {s.enabled && s.appId === null && mayChange && <Btn variant={s.failure ? "primary" : "ghost"} loading={check.isPending || reading} onClick={() => check.mutate()}>{t(reading ? "appErrors.readingShort" : "appErrors.check")}</Btn>}
        </div>
      </div>
    </SectionCard>
  );
}

type Client = ReturnType<typeof useQueryClient>;
const put = (qc: Client, next: ErrorSource) => qc.setQueryData<ErrorSource[]>(["error-sources"], (all) => all?.map((s) => (s.id === next.id ? next : s)));

function Settings({ s }: { s: ErrorSource }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const own = s.appId !== null;
  const mayChange = useMayChange(s);
  // null: not touched. Then it shows what the hub has, also when somebody else changes it, and is not sent
  const [newName, setName] = useState<string | null>(null);
  const [newDays, setDays] = useState<string | null>(null);
  const [newKeys, setKeys] = useState<string | null>(null);
  const name = newName ?? s.name;
  const days = newDays ?? String(s.retentionDays);
  const keys = newKeys ?? s.allowedKeys.join("\n");
  const [key, setKey] = useState("");
  const ids = { name: useFieldId("src-name"), days: useFieldId("src-days"), keys: useFieldId("src-keys") };
  const allowed = namesOf(keys);
  const wrong = wrongName(allowed);
  const daysOk = Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 90;
  const change: UpdateErrorSource = {
    ...(!own && name.trim() !== s.name ? { name: name.trim() } : {}),
    ...(Number(days) !== s.retentionDays ? { retentionDays: Number(days) } : {}),
    ...(allowed.join("\n") !== s.allowedKeys.join("\n") ? { allowedKeys: allowed } : {}),
    ...(key.trim() ? { key } : {}),
  };
  const save = useMutation({
    gcTime: 0, // it may hold a key
    mutationFn: (input: UpdateErrorSource) => api.updateErrorSource(s.id, input),
    onSuccess: (next, input) => {
      put(qc, next);
      if (input.enabled === undefined) {
        setName(null);
        setDays(null);
        setKeys(null);
        setKey("");
      }
      toast(t(input.enabled === undefined ? "appErrors.saved" : next.enabled ? "appErrors.turnedOn" : "appErrors.turnedOff"), "success");
    },
  });
  if (!mayChange) return null;
  const ready = Object.keys(change).length > 0 && daysOk && !wrong && allowed.length <= 32 && (own || name.trim() !== "");
  return (
    <SectionCard title={t("appErrors.settings")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {!own && <Field label={t("appErrors.name")} htmlFor={ids.name}><TextInput id={ids.name} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} /></Field>}
        {!own && <p style={text}>{t("appErrors.appId")}: <span className="mono">{s.app}</span></p>}
        <Field label={t("appErrors.retention")} htmlFor={ids.days} hint={t("appErrors.retentionHint")} error={daysOk ? undefined : t("appErrors.retentionRange")} style={{ maxWidth: 240 }}>
          <NumberInput id={ids.days} min={1} max={90} value={days} onChange={(e) => setDays(e.target.value)} />
        </Field>
        <Field label={t("appErrors.allowed")} htmlFor={ids.keys} hint={t("appErrors.allowedHint")} error={wrong ? t("appErrors.allowedWrong", { name: wrong }) : allowed.length > 32 ? t("appErrors.allowedMany") : undefined}>
          <Textarea id={ids.keys} mono rows={3} value={keys} spellCheck={false} onChange={(e) => setKeys(e.target.value)} />
        </Field>
        {!own && <MoreInfo label={t("appErrors.newKey")}><KeyField label={t("appErrors.key")} hint={t("appErrors.newKeyHint")} value={key} onChange={setKey} /></MoreInfo>}
        {save.isError && <p role="alert" style={{ ...text, color: "var(--c-r)" }}>{save.error.message}</p>}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <Btn variant="ghost" loading={save.isPending && save.variables?.enabled === undefined} disabled={save.isPending || !ready || (key.trim() !== "" && !looksLikeKey(key))} onClick={() => save.mutate(change, { onSuccess: () => save.reset() })}>{t("appErrors.save")}</Btn>
          <Btn variant="ghost" loading={save.isPending && save.variables?.enabled !== undefined} disabled={save.isPending} onClick={() => save.mutate({ enabled: !s.enabled })}>{t(s.enabled ? "appErrors.turnOff" : "appErrors.turnOn")}</Btn>
        </div>
      </div>
    </SectionCard>
  );
}

/** Deleting what one person left, and deleting all of it. */
function Remove({ s }: { s: ErrorSource }) {
  const t = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const router = useRouter();
  const qc = useQueryClient();
  const [person, setPerson] = useState("");
  const personId = useFieldId("src-person");
  const mayChange = useMayChange(s);
  const failed = (e: unknown) => toast(e instanceof Error && e.message ? e.message : t("appErrors.changeFailed"), "error");
  const forget = useMutation({
    mutationFn: () => api.forgetErrorPerson(s.id, person.trim()),
    onSuccess: ({ removed }) => {
      setPerson("");
      void qc.invalidateQueries({ queryKey: ["error-groups"] });
      toast(t("appErrors.forgotten", { n: formatNumber(removed) }), "success");
    },
    onError: failed,
  });
  const remove = useMutation({
    mutationFn: () => api.deleteErrorSource(s.id),
    onSuccess: () => {
      qc.setQueryData<ErrorSource[]>(["error-sources"], (all) => all?.filter((x) => x.id !== s.id));
      void qc.invalidateQueries({ queryKey: ["error-groups"] });
      toast(t("appErrors.removed"), "success");
      router.push("/errors/sources");
    },
    onError: failed,
  });
  if (!mayChange) return null;
  const askForget = async () => {
    if (person.trim() && !forget.isPending && (await confirm({ title: t("appErrors.forgetTitle", { person: person.trim() }), body: t("appErrors.forgetBody"), confirmLabel: t("appErrors.forget"), danger: true }))) forget.mutate();
  };
  const ask = async () => {
    if (await confirm({ title: t("appErrors.removeTitle", { name: s.name }), body: t(s.appId ? "appErrors.removeOwnBody" : "appErrors.removeBody"), confirmLabel: t("appErrors.remove"), danger: true })) remove.mutate();
  };
  return (
    <SectionCard title={t("appErrors.dataTitle")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 14, alignItems: "flex-start" }}>
        <form onSubmit={(e) => { e.preventDefault(); void askForget(); }} style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: 8, width: "100%" }}>
          <Field label={t("appErrors.person")} htmlFor={personId} hint={t("appErrors.personHint")} style={{ flex: "1 1 240px" }}>
            <TextInput id={personId} value={person} maxLength={300} autoComplete="off" onChange={(e) => setPerson(e.target.value)} />
          </Field>
          <Btn type="submit" variant="ghost" loading={forget.isPending} disabled={!person.trim()}>{t("appErrors.forget")}</Btn>
        </form>
        <Btn variant="dangerGhost" loading={remove.isPending} onClick={() => void ask()}>{t("appErrors.remove")}</Btn>
      </div>
    </SectionCard>
  );
}
