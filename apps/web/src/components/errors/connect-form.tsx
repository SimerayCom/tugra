"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { FIREBASE_APP_ID, looksLikeKey } from "../../lib/app-errors";
import { defaultTeamId, teamAllows } from "../../lib/team-scope";
import { ErrorState } from "../error-state";
import { Field, Textarea, TextInput, useFieldId } from "../form";
import { PageHeader } from "../page-header";
import { TeamPicker } from "../team-picker";
import { useTeamScope } from "../team-scope";
import { Btn, EmptyState, SectionCard, Spinner } from "../ui";

const text = { margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.55 } as const;
const MAX_KEY = 20_000;
const LINKS = {
  api: "https://console.cloud.google.com/apis/library/firebasecrashlytics.googleapis.com",
  account: "https://console.cloud.google.com/iam-admin/serviceaccounts",
  appId: "https://console.firebase.google.com/",
};

function Out({ href, children }: { href: string; children: ReactNode }) {
  return <a className="tg-link" href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
}

/** Choosing the key file, or pasting what is in it. */
export function KeyField({ value, onChange, label, hint }: { value: string; onChange: (key: string) => void; label: string; hint?: string }) {
  const t = useT();
  const id = useFieldId("err-key");
  const file = useRef<HTMLInputElement>(null);
  const [unread, setUnread] = useState(false);
  const wrong = unread ? t("appErrors.keyUnread") : value.trim() !== "" && !looksLikeKey(value) ? t("appErrors.keyWrong") : undefined;
  const read = async (f: File | undefined) => {
    if (!f) return;
    try {
      const content = f.size > MAX_KEY ? null : await f.text();
      setUnread(content === null);
      if (content !== null) onChange(content);
    } catch {
      setUnread(true);
    }
  };
  return (
    <Field label={label} htmlFor={id} hint={hint} error={wrong}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
        <input ref={file} type="file" accept=".json,application/json" hidden data-testid="key-file" onChange={(e) => { void read(e.target.files?.[0]); e.target.value = ""; }} />
        <Btn variant="ghost" onClick={() => file.current?.click()}>{t("appErrors.keyFile")}</Btn>
        <Textarea id={id} mono rows={4} value={value} maxLength={MAX_KEY} aria-invalid={!!wrong} placeholder={'{ "type": "service_account", … }'} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} onChange={(e) => { setUnread(false); onChange(e.target.value); }} />
      </div>
    </Field>
  );
}

/** Connects a mobile app whose crashes Crashlytics collects. What is wrong with the key or the role shows on the next page, while the first read runs. */
export function ConnectForm() {
  const t = useT();
  const router = useRouter();
  const qc = useQueryClient();
  const scope = useTeamScope();
  const { data, isError, error, refetch } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const teams = (data ?? []).filter((x) => teamAllows(x, "integrations") && teamAllows(x, "apps:config"));
  const [picked, setPicked] = useState("");
  const teamId = picked || defaultTeamId(scope.teamId, teams);
  const [name, setName] = useState("");
  const [app, setApp] = useState("");
  const [key, setKey] = useState("");
  const ids = { team: useFieldId("err-team"), name: useFieldId("err-name"), app: useFieldId("err-app") };
  const connect = useMutation({
    gcTime: 0, // it holds the key
    mutationFn: () => api.connectErrorSource({ teamId, kind: "crashlytics", name: name.trim(), app: app.trim(), key }),
    onSuccess: (source) => {
      setKey("");
      void qc.invalidateQueries({ queryKey: ["error-sources"] });
      router.push(`/errors/sources/${source.id}`);
    },
  });
  const appOk = FIREBASE_APP_ID.test(app.trim());
  const ready = teamId !== "" && name.trim() !== "" && appOk && looksLikeKey(key);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready && !connect.isPending) connect.mutate();
  };
  const header = <PageHeader breadcrumb={[{ label: t("appErrors.title"), href: "/errors" }, { label: t("appErrors.sources"), href: "/errors/sources" }, { label: t("appErrors.connect") }]} title={t("appErrors.connect")} />;
  if (!data) return <div style={{ padding: "var(--page-pad)" }}>{header}{isError ? <ErrorState onRetry={() => void refetch()} error={error} /> : <Spinner />}</div>;
  if (!teams.length) return <div style={{ padding: "var(--page-pad)" }}>{header}<EmptyState title={t("appErrors.connectDeniedTitle")}>{t("appErrors.connectDenied")}</EmptyState></div>;
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 760 }}>
      {header}
      <SectionCard title={t("appErrors.beforeTitle")}>
        <ol style={{ ...text, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 8 }}>
          <li>{t("appErrors.beforeApi")} <Out href={LINKS.api}>{t("appErrors.openPage")}</Out></li>
          <li>{t("appErrors.beforeAccount")} <Out href={LINKS.account}>{t("appErrors.openPage")}</Out></li>
          <li>{t("appErrors.beforeKey")}</li>
        </ol>
      </SectionCard>
      <SectionCard title={t("appErrors.connectTitle")}>
        <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {teams.length > 1 && (
            <Field label={t("appErrors.team")} htmlFor={ids.team}><TeamPicker id={ids.team} value={teamId} teams={teams} onChange={setPicked} /></Field>
          )}
          <Field label={t("appErrors.name")} htmlFor={ids.name} hint={t("appErrors.nameHint")}>
            <TextInput id={ids.name} value={name} maxLength={100} autoComplete="off" onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t("appErrors.appId")} htmlFor={ids.app} hint={t("appErrors.appIdHint")} error={app.trim() !== "" && !appOk ? t("appErrors.appIdWrong") : undefined}>
            <TextInput id={ids.app} mono value={app} maxLength={200} placeholder="1:1234567890:android:0a1b2c3d4e5f" autoComplete="off" spellCheck={false} onChange={(e) => setApp(e.target.value)} />
          </Field>
          <p style={{ ...text, fontSize: 12 }}><Out href={LINKS.appId}>{t("appErrors.findAppId")}</Out></p>
          <KeyField label={t("appErrors.key")} hint={t("appErrors.keyHint")} value={key} onChange={setKey} />
          {connect.isError && <p role="alert" style={{ ...text, color: "var(--c-r)", overflowWrap: "anywhere" }}>{connect.error.message}</p>}
          <div><Btn type="submit" loading={connect.isPending} disabled={!ready}>{t("appErrors.connectNow")}</Btn></div>
        </form>
      </SectionCard>
    </div>
  );
}
