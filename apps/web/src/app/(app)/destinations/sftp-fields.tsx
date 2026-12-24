"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useT } from "../../../i18n/provider";
import { Btn } from "../../../components/ui";
import { Checkbox, Field, NumberInput, Textarea, TextInput } from "../../../components/form";

export interface SftpCredential {
  kind: "password" | "key";
  password: string;
  privateKey: string;
}
export type SftpValues = SftpCredential & { host: string; port: string; username: string; path: string };
export const emptySftp: SftpValues = { host: "", port: "22", username: "", path: "", kind: "password", password: "", privateKey: "" };

/** The hub's rule for the directory. */
export const validSftpPath = (p: string) => /^[A-Za-z0-9._/-]+$/.test(p) && !p.split("/").includes("..");

const bare = (v: string) => v.trim().replace(/^SHA256:/, "").replace(/=+$/, "");

/**
 * The host key to save: typed by hand, or read through a server of the team AND confirmed by the person. Whatever was read or
 * typed is dropped when the server it belongs to (team, host, port) changes.
 */
export function useHostKey(teamId: string, host: string, port: number, saved = "") {
  const target = `${teamId}|${host}|${port}`;
  const current = useRef(target);
  current.current = target;
  const [read, setRead] = useState<{ target: string; fingerprint: string } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [typed, setTyped] = useState("");
  const fetch = useMutation({
    mutationFn: async () => {
      const r = await api.readSftpHostKey({ teamId, host, port });
      if (current.current !== target) return null; // the form names another server by now
      setRead({ target, fingerprint: r.fingerprint });
      setConfirmed(false);
      setTyped("");
      return null;
    },
  });
  const clear = fetch.reset;
  const reset = () => {
    setRead(null);
    setConfirmed(false);
    setTyped("");
    clear();
  };
  useEffect(reset, [target]); // eslint-disable-line react-hooks/exhaustive-deps

  const seen = read?.target === target ? read.fingerprint : null;
  const typedValid = /^(SHA256:)?[A-Za-z0-9+/]{43}=?$/.test(typed.trim());
  const value = typed.trim() ? (typedValid ? typed.trim() : null) : seen && confirmed ? seen : null;
  return {
    seen,
    typed,
    typedValid,
    confirmed,
    value,
    /** A different key from the saved one, ready to replace it. */
    changed: !!value && bare(value) !== saved,
    /** Something was read or typed that is not yet fit to save. */
    pending: typed.trim() ? !typedValid : !!seen && seen !== saved && !confirmed,
    canRead: !!teamId && !!host && Number.isInteger(port) && port > 0 && port <= 65535,
    reading: fetch.isPending,
    error: fetch.isError ? (fetch.error as Error).message : null,
    fetch: () => fetch.mutate(),
    reset,
    setTyped,
    setConfirmed,
  };
}

const hint = { fontSize: 11, color: "var(--c-tx3)", lineHeight: 1.5 } as const;

export function HostKeyField({ state, saved }: { state: ReturnType<typeof useHostKey>; saved?: string }) {
  const t = useT();
  const same = !!saved && state.seen === saved;
  return (
    <div role="group" aria-label={t("destinations.hostKeyTitle")} style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%", minWidth: 0 }}>
      {saved && (
        <div style={{ fontSize: 12, color: "var(--c-tx2)" }}>
          {t("destinations.hostKeySaved")} <code className="mono" style={{ overflowWrap: "anywhere" }}>SHA256:{saved}</code>
        </div>
      )}
      <div>
        <Btn variant="ghost" onClick={state.fetch} disabled={!state.canRead || state.reading}>
          {state.reading ? t("destinations.hostKeyReading") : t("destinations.hostKeyRead")}
        </Btn>
      </div>
      {state.error && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{state.error}</div>}
      {state.seen && (
        <>
          <div style={hint}>{t("destinations.hostKeySeen")}</div>
          <code className="mono" style={{ fontSize: 12, overflowWrap: "anywhere", userSelect: "all" }}>SHA256:{state.seen}</code>
          {same ? (
            <div style={hint}>{t("destinations.hostKeySame")}</div>
          ) : (
            <>
              {saved && <div role="alert" style={{ fontSize: 12, color: "var(--c-am)" }}>{t("destinations.hostKeyDiffers")}</div>}
              <div style={hint}>{t("destinations.hostKeyCompare")}</div>
              {!state.typed.trim() && <Checkbox checked={state.confirmed} onChange={state.setConfirmed} label={t("destinations.hostKeyConfirm")} />}
            </>
          )}
        </>
      )}
      <Field label={t("destinations.hostKeyTyped")} error={state.typed.trim() && !state.typedValid ? t("destinations.hostKeyTypedInvalid") : undefined} style={{ maxWidth: 480 }}>
        <TextInput mono value={state.typed} onChange={(e) => state.setTyped(e.target.value)} placeholder="SHA256:…" autoComplete="off" spellCheck={false} />
      </Field>
      {saved && !!state.typed.trim() && state.changed && !(state.seen && !same) && (
        <div role="alert" style={{ fontSize: 12, color: "var(--c-am)" }}>{t("destinations.hostKeyDiffers")}</div>
      )}
    </div>
  );
}

/** Password or private key, never both. */
export function CredentialFields<T extends SftpCredential>({ value, onChange, keep }: { value: T; onChange: (v: T) => void; keep?: boolean }) {
  const t = useT();
  const kinds = ["password", "key"] as const;
  const label = { password: t("destinations.password"), key: t("destinations.privateKey") };
  const arrows = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const next = value.kind === "password" ? "key" : "password";
    onChange({ ...value, kind: next });
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-kind="${next}"]`)?.focus();
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%" }}>
      <div role="radiogroup" aria-label={t("destinations.credential")} onKeyDown={arrows} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <span aria-hidden style={{ fontSize: 12, color: "var(--c-tx2)" }}>{t("destinations.credential")}</span>
        {kinds.map((k) => (
          <Btn key={k} data-kind={k} role="radio" aria-checked={value.kind === k} tabIndex={value.kind === k ? 0 : -1} variant="ghost" onClick={() => onChange({ ...value, kind: k })} style={value.kind === k ? { border: "1px solid var(--c-a)", color: "var(--c-a)" } : undefined}>
            {label[k]}
          </Btn>
        ))}
      </div>
      {value.kind === "password" ? (
        <Field label={keep ? t("destinations.passwordKeep") : label.password} style={{ maxWidth: 320 }}>
          <TextInput type="password" autoComplete="new-password" required={!keep} value={value.password} onChange={(e) => onChange({ ...value, password: e.target.value })} />
        </Field>
      ) : (
        <Field label={keep ? t("destinations.privateKeyKeep") : label.key} hint={t("destinations.privateKeyHint")} style={{ maxWidth: 560 }}>
          <Textarea mono rows={5} autoComplete="off" spellCheck={false} required={!keep} value={value.privateKey} onChange={(e) => onChange({ ...value, privateKey: e.target.value })} />
        </Field>
      )}
    </div>
  );
}

/** The SFTP part of the add form. */
export function SftpFields({ value, onChange, hostKey }: { value: SftpValues; onChange: (v: SftpValues) => void; hostKey: ReturnType<typeof useHostKey> }) {
  const t = useT();
  const set = (patch: Partial<SftpValues>) => onChange({ ...value, ...patch });
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, width: "100%" }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 180px), 1fr))", gap: 8, alignItems: "start" }}>
        <Field label={t("destinations.host")}>
          <TextInput required autoComplete="off" autoCapitalize="none" spellCheck={false} value={value.host} onChange={(e) => set({ host: e.target.value })} />
        </Field>
        <Field label={t("destinations.port")}>
          <NumberInput required min={1} max={65535} value={value.port} onChange={(e) => set({ port: e.target.value })} />
        </Field>
        <Field label={t("destinations.username")}>
          <TextInput required autoComplete="off" autoCapitalize="none" spellCheck={false} value={value.username} onChange={(e) => set({ username: e.target.value })} />
        </Field>
        <Field label={t("destinations.directory")} hint={t("destinations.directoryHint")} error={value.path && !validSftpPath(value.path) ? t("destinations.directoryInvalid") : undefined}>
          <TextInput required autoComplete="off" autoCapitalize="none" spellCheck={false} value={value.path} onChange={(e) => set({ path: e.target.value })} />
        </Field>
      </div>
      <CredentialFields value={value} onChange={onChange} />
      <HostKeyField state={hostKey} />
    </div>
  );
}
