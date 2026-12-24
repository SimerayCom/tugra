"use client";

import React, { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Trash2 } from "lucide-react";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { formatDate } from "../../../lib/format-time";
import { addPasskey, passkeyCancelled, passkeyExists, passkeySupport, type PasskeySupport } from "../../../lib/passkeys";
import { describeDevice } from "../../../lib/pwa";
import type { Passkey } from "../../../lib/types";
import { useT } from "../../../i18n/provider";
import { useConfirm } from "../../../components/confirm";
import { ErrorState } from "../../../components/error-state";
import { IconBtn } from "../../../components/icon-btn";
import { Skeleton } from "../../../components/skeleton";
import { useToast } from "../../../components/toast";
import { Btn, Card } from "../../../components/ui";

const hint: React.CSSProperties = { fontSize: 12, color: "var(--c-tx3)", margin: "4px 0 14px", lineHeight: 1.5 };
const label: React.CSSProperties = { display: "block", fontSize: 12, color: "var(--c-tx2)" };
const field: React.CSSProperties = {
  width: "100%",
  marginTop: 4,
  padding: "9px 11px",
  background: "var(--c-el)",
  border: "1px solid var(--c-bd)",
  borderRadius: "var(--r1)",
  color: "var(--c-tx)",
  fontSize: 14,
  fontFamily: "inherit",
  boxSizing: "border-box",
};

/** The signed-in user's passkeys: add one (password, and the 2FA code when 2FA is on), rename, remove. */
export function PasskeysCard() {
  const t = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const { data: passkeys = [], isLoading, isError, refetch } = useQuery({ queryKey: ["passkeys"], queryFn: () => api.listPasskeys() });
  const [support, setSupport] = useState<PasskeySupport | null>(null); // known in the browser only
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  useEffect(() => setSupport(passkeySupport()), []);

  const refresh = () => qc.invalidateQueries({ queryKey: ["passkeys"] });
  const remove = useMutation({ mutationFn: (id: string) => api.removePasskey(id), onSettled: refresh });
  const askRemove = async (p: Passkey) => {
    if (await confirm({ body: t("settings.passkeyRemoveConfirm", { name: p.name }), danger: true })) remove.mutate(p.id);
  };

  return (
    <Card style={{ padding: 18 }}>
      <div style={{ fontWeight: 600 }}>{t("settings.passkeys")}</div>
      <p style={hint}>{t("settings.passkeysDesc")}</p>

      {isLoading ? (
        <Skeleton height={16} width="50%" />
      ) : isError && passkeys.length === 0 ? (
        <ErrorState onRetry={() => void refetch()} />
      ) : passkeys.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--c-tx3)" }}>{t("settings.passkeysNone")}</div>
      ) : (
        <ul aria-label={t("settings.passkeys")} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
          {passkeys.map((p) => (
            <li key={p.id} style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 44, flexWrap: "wrap" }}>
              {renaming === p.id ? (
                <RenameForm passkey={p} onDone={() => { setRenaming(null); void refresh(); }} onCancel={() => setRenaming(null)} />
              ) : (
                <>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis" }}>{p.name}</div>
                    <div style={{ fontSize: 11, color: "var(--c-tx3)" }}>
                      {t("settings.passkeyCreated", { date: formatDate(p.createdAt) })}
                      {p.lastUsedAt && ` · ${t("settings.passkeyLastUsed", { date: formatDate(p.lastUsedAt) })}`}
                    </div>
                    {support !== null && p.host !== window.location.host && (
                      <div style={{ fontSize: 11, color: "var(--c-am)", overflowWrap: "anywhere" }}>{t("settings.passkeyOtherHost", { host: p.host })}</div>
                    )}
                  </div>
                  <IconBtn label={t("settings.passkeyRename", { name: p.name })} onClick={() => setRenaming(p.id)}><Pencil size={15} /></IconBtn>
                  <IconBtn label={t("settings.passkeyRemove", { name: p.name })} danger onClick={() => askRemove(p)}><Trash2 size={15} /></IconBtn>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      <div style={{ marginTop: 14 }}>
        {adding ? (
          <AddForm
            onCancel={() => setAdding(false)}
            onDone={() => {
              setAdding(false);
              toast(t("settings.passkeyAdded"), "success");
              void refresh();
            }}
          />
        ) : support === "ok" ? (
          <Btn onClick={() => setAdding(true)}>{t("settings.passkeyAdd")}</Btn>
        ) : (
          support && <p role="note" style={{ ...hint, margin: 0 }}>{support === "needs-domain" ? t("settings.passkeysNeedDomain") : t("settings.passkeysUnsupported")}</p>
        )}
      </div>
    </Card>
  );
}

function AddForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const t = useT();
  const { user } = useAuth();
  const [name, setName] = useState(() => describeDevice(navigator.userAgent));
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const needsCode = !!user?.twoFaEnabled;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      await addPasskey(name.trim(), password, needsCode ? code.trim() : undefined);
      onDone();
    } catch (e2) {
      setErr(passkeyExists(e2) ? t("settings.passkeyExists") : passkeyCancelled(e2) ? t("settings.passkeyCancelled") : e2 instanceof Error ? e2.message : t("settings.passkeyCancelled"));
      setCode(""); // a 2FA code works once
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 10, maxWidth: 420 }}>
      <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("settings.passkeyAddDesc")}</div>
      <label style={label}>
        {t("settings.passkeyName")}
        <input style={field} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required />
      </label>
      <label style={label}>
        {t("settings.currentPassword")}
        <input style={field} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
      </label>
      {needsCode && (
        <label style={label}>
          {t("settings.codePrompt")}
          <input style={field} className="mono" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} maxLength={14} required />
        </label>
      )}
      {err && <div role="alert" style={{ fontSize: 13, color: "var(--c-r)" }}>{err}</div>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Btn type="submit" disabled={busy || !name.trim() || !password || (needsCode && code.trim().length < 6)}>{busy ? "…" : t("settings.passkeyContinue")}</Btn>
        <Btn variant="ghost" onClick={onCancel} disabled={busy}>{t("common.cancel")}</Btn>
      </div>
    </form>
  );
}

function RenameForm({ passkey, onDone, onCancel }: { passkey: Passkey; onDone: () => void; onCancel: () => void }) {
  const t = useT();
  const [name, setName] = useState(passkey.name);
  const rename = useMutation({ mutationFn: () => api.renamePasskey(passkey.id, name.trim()), onSuccess: onDone });
  return (
    <form onSubmit={(e) => { e.preventDefault(); rename.mutate(); }} style={{ display: "flex", gap: 8, flex: 1, flexWrap: "wrap", alignItems: "center" }}>
      <input style={{ ...field, marginTop: 0, width: "auto", flex: "1 1 160px", minWidth: 0 }} aria-label={t("settings.passkeyName")} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoFocus />
      <Btn type="submit" disabled={rename.isPending || !name.trim()}>{t("common.save")}</Btn>
      <Btn variant="ghost" onClick={onCancel}>{t("common.cancel")}</Btn>
    </form>
  );
}
