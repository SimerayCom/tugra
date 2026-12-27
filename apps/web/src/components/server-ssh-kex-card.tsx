"use client";

import { useState, type CSSProperties, type ReactNode } from "react";
import { Check, FlaskConical, Search, Undo2 } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { formatMedium } from "../lib/format-time";
import type { SshKexView } from "../lib/types";
import { Badge, Btn, SectionCard } from "./ui";
import { useToast } from "./toast";

export const SSH_KEX_QUERY_KEY = (id: string) => ["server-ssh-kex", id] as const;

const STATE_TONE: Record<SshKexView["state"], "ok" | "warn" | "muted"> = { off: "muted", native: "ok", trial: "warn", on: "ok" };
const text: CSSProperties = { fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.55, margin: "0 0 10px" };
const dim: CSSProperties = { fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5, margin: "0 0 10px" };
const list: CSSProperties = { margin: "4px 0 12px", paddingLeft: 18, fontSize: 12, color: "var(--c-tx2)", lineHeight: 1.6 };
const code: CSSProperties = { fontFamily: "var(--font-mono, monospace)", overflowWrap: "anywhere" };

/**
 * Post-quantum SSH only (Maintenance tab): look first, then a trial the server ends by itself, then keep or undo. Reading the server starts a
 * short helper on it, so nothing is read until asked for. One main button at a time; who would lose access is said before the trial.
 */
export function ServerSshKexCard({ id, canWrite, online = true }: { id: string; canWrite: boolean; online?: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [asked, setAsked] = useState(false);

  const q = useQuery({
    queryKey: SSH_KEX_QUERY_KEY(id),
    queryFn: () => api.getServerSshKex(id),
    enabled: asked && canWrite,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    // once, shortly after the server has ended a trial by itself
    refetchInterval: (s) => {
      const ends = s.state.data?.trialEndsAt;
      return ends ? Math.max(15_000, new Date(ends).getTime() - Date.now() + 15_000) : false;
    },
  });
  const onDone = (key: "sshKex.done.trial" | "sshKex.done.keep" | "sshKex.done.undo") => (v: SshKexView) => {
    qc.setQueryData(SSH_KEX_QUERY_KEY(id), v);
    toast(t(key), "success");
  };
  const trial = useMutation({ mutationFn: () => api.startServerSshKexTrial(id), onSuccess: onDone("sshKex.done.trial"), onError: () => q.refetch() });
  const keep = useMutation({ mutationFn: () => api.keepServerSshKex(id), onSuccess: onDone("sshKex.done.keep"), onError: () => q.refetch() });
  const undo = useMutation({ mutationFn: () => api.undoServerSshKex(id), onSuccess: onDone("sshKex.done.undo"), onError: () => q.refetch() });
  const busy = trial.isPending || keep.isPending || undo.isPending;
  const start = (m: typeof trial) => {
    for (const x of [trial, keep, undo]) x.reset();
    m.mutate();
  };
  const err = (trial.error ?? keep.error ?? undo.error ?? q.error) as Error | null;
  const v = q.data;
  const off = !online || busy || q.isFetching;

  if (!canWrite) return null;
  return (
    <SectionCard
      id="server-ssh-kex"
      title={t("sshKex.title")}
      desc={t("sshKex.desc")}
      right={v ? <Badge tone={STATE_TONE[v.state]}>{t(`sshKex.state.${v.state}`)}</Badge> : undefined}
      style={{ marginTop: 20 }}
    >
      {!v && (
        <Btn variant="ghost" icon={Search} loading={q.isFetching} disabled={!online} onClick={() => (asked ? void q.refetch() : setAsked(true))}>
          {t("sshKex.check")}
        </Btn>
      )}
      {!online && <p role="note" style={{ ...dim, margin: "8px 0 0" }}>{t("sshKex.offline")}</p>}

      {v?.state === "native" && <p style={{ ...text, margin: 0 }}>{t("sshKex.native", { version: v.version ?? "OpenSSH" })}</p>}

      {v?.state === "off" && v.blocker && (
        <>
          <p style={{ ...text, margin: 0 }}>{t(`sshKex.blocker.${v.blocker}`, { version: v.version ?? "OpenSSH" })}</p>
          {v.blocker === "tugra_sftp" && <SftpList v={v} />}
        </>
      )}

      {v?.state === "off" && !v.blocker && (
        <>
          <Names label={t("sshKex.keeps")} names={v.keeps} />
          <Names label={t("sshKex.drops")} names={v.drops} />
          <p style={{ ...text, fontWeight: 600, marginBottom: 4 }}>{t("sshKex.clientsTitle")}</p>
          <ul style={list}>
            <li>{t("sshKex.clientsOk")}</li>
            <li>{t("sshKex.clientsOld")}</li>
            <li>{t("sshKex.clientsCoolify")}</li>
          </ul>
          <Logins v={v} />
          {v.sftpDestinations.others > 0 && <p role="note" style={{ ...text, color: "var(--c-am)" }}>{t("sshKex.sftpOutside", { count: v.sftpDestinations.others })}</p>}
          {v.sftpDestinations.unknown > 0 && <p style={{ ...text, color: "var(--c-am)" }}>{t("sshKex.sftpUnknown", { count: v.sftpDestinations.unknown })}</p>}
          <p style={text}>{t("sshKex.trialHow")}</p>
          <Btn icon={FlaskConical} loading={trial.isPending} disabled={off} onClick={() => start(trial)}>{t("sshKex.trial")}</Btn>
        </>
      )}

      {v?.state === "trial" && (
        <>
          <p style={text}>{v.trialEndsAt ? t("sshKex.trialUntil", { at: formatMedium(v.trialEndsAt) }) : t("sshKex.trialNoTimer")}</p>
          <p style={text}>{t("sshKex.trialTest")}</p>
          <Logins v={v} />
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <Btn icon={Check} loading={keep.isPending} disabled={off} onClick={() => start(keep)}>{t("sshKex.keep")}</Btn>
            <Btn variant="ghost" icon={Undo2} loading={undo.isPending} disabled={off} onClick={() => start(undo)}>{t("sshKex.undo")}</Btn>
          </div>
        </>
      )}

      {v?.state === "on" && (
        <>
          <Names label={t("sshKex.onlyThese")} names={v.keeps} />
          {v.sftpDestinations.names.length + v.sftpDestinations.others > 0 && (
            <>
              <p role="alert" style={{ ...text, color: "var(--c-am)", margin: 0 }}>{t("sshKex.onSftp")}</p>
              <SftpList v={v} />
            </>
          )}
          <p style={dim}>{t("sshKex.onHint")}</p>
          <Btn variant="ghost" icon={Undo2} loading={undo.isPending} disabled={off} onClick={() => start(undo)}>{t("sshKex.undo")}</Btn>
        </>
      )}

      {err && <p role="alert" style={{ fontSize: 12, color: "var(--c-r)", lineHeight: 1.5, margin: "10px 0 0", overflowWrap: "anywhere" }}>{err.message}</p>}
    </SectionCard>
  );
}

function Names({ label, names }: { label: ReactNode; names: string[] }) {
  if (names.length === 0) return null;
  return (
    <div style={{ ...dim, color: "var(--c-tx2)" }}>
      {label} <span style={code}>{names.join(", ")}</span>
    </div>
  );
}

function SftpList({ v }: { v: SshKexView }) {
  const t = useT();
  const { names, others } = v.sftpDestinations;
  return (
    <ul style={{ ...list, marginTop: 8 }}>
      {names.map((n) => <li key={n} style={{ overflowWrap: "anywhere" }}>{n}</li>)}
      {others > 0 && <li>{t("sshKex.sftpOthers", { count: others })}</li>}
    </ul>
  );
}

/** Who has logged in lately: the machines to try during the trial. */
function Logins({ v }: { v: SshKexView }) {
  const t = useT();
  if (v.logins === null) return <p style={dim}>{t("sshKex.loginsUnknown")}</p>;
  if (v.logins.length === 0) return <p style={dim}>{t("sshKex.loginsNone")}</p>;
  return (
    <>
      <p style={{ ...text, marginBottom: 0 }}>{t("sshKex.logins")}</p>
      <ul style={list}>
        {v.logins.map((l) => (
          <li key={`${l.user} ${l.address}`}>
            <span style={code}>{l.user}@{l.address}</span> · {t("sshKex.loginCount", { count: l.count })}
          </li>
        ))}
      </ul>
    </>
  );
}
