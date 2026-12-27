"use client";

import React, { useState } from "react";
import type { ApiToken, ApiTokenScope } from "../../../lib/types";
import { useT } from "../../../i18n/provider";
import { Btn } from "../../../components/ui";
import { EXPIRY_CHOICES, SCOPE_OPTIONS, field } from "./api-token-form";
import { CheckInput, NativeSelect } from "@/components/native-controls";

const box: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 10, padding: 12, margin: 0, minWidth: 0, border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", background: "var(--c-el)" };

function Actions({ label, pending, disabled, error, onCancel }: { label: string; pending: boolean; disabled?: boolean; error: string | null; onCancel: () => void }) {
  const t = useT();
  return (
    <>
      {error && <div role="alert" style={{ color: "var(--c-r)", fontSize: 12 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Btn type="submit" loading={pending} disabled={disabled} style={{ minHeight: 44 }}>{label}</Btn>
        <Btn variant="ghost" onClick={onCancel} style={{ minHeight: 44 }}>{t("common.cancel")}</Btn>
      </div>
    </>
  );
}

/** Give an expired (or nearly expired) token a new secret and a new expiry. */
export function ApiTokenRenew({ token, pending, error, onRenew, onCancel }: { token: ApiToken; pending: boolean; error: string | null; onRenew: (days: number | null) => void; onCancel: () => void }) {
  const t = useT();
  const [expiry, setExpiry] = useState(EXPIRY_CHOICES[0].value);
  const id = `tok-renew-${token.id}`;
  return (
    <form aria-label={t("settings.tokenRenewNamed", { name: token.name })} style={box} onSubmit={(e) => { e.preventDefault(); if (!pending) onRenew(EXPIRY_CHOICES.find((c) => c.value === expiry)?.days ?? null); }}>
      <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx2)" }}>{t("settings.tokenRenewBody")}</p>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor={id} style={{ fontSize: 12, fontWeight: 600 }}>{t("settings.tokenRenewExpiry")}</label>
        <NativeSelect id={id} style={{ ...field, background: "var(--c-bg)", maxWidth: 260 }} value={expiry} onChange={(e) => setExpiry(e.target.value)}>
          {EXPIRY_CHOICES.map((c) => <option key={c.value} value={c.value}>{t(`settings.${c.label}`)}</option>)}
        </NativeSelect>
        {expiry === "never" && <span role="note" style={{ fontSize: 12, color: "var(--c-am)" }}>{t("settings.tokenExpiryNeverHint")}</span>}
      </div>
      <Actions label={t("settings.tokenRenew")} pending={pending} error={error} onCancel={onCancel} />
    </form>
  );
}

/** Take scopes away from a token. The secret stays, and what is taken away cannot be given back. */
export function ApiTokenNarrow({ token, pending, error, onNarrow, onCancel }: { token: ApiToken; pending: boolean; error: string | null; onNarrow: (scopes: ApiTokenScope[]) => void; onCancel: () => void }) {
  const t = useT();
  const [kept, setKept] = useState<ApiTokenScope[]>(token.scopes);
  const held = SCOPE_OPTIONS.filter((s) => token.scopes.includes(s.key));
  const next = held.filter((s) => kept.includes(s.key)).map((s) => s.key);
  return (
    <form aria-label={t("settings.tokenNarrowNamed", { name: token.name })} style={box} onSubmit={(e) => { e.preventDefault(); if (!pending) onNarrow(next); }}>
      <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx2)" }}>{t("settings.tokenNarrowBody")}</p>
      {held.map((s) => (
        <label key={s.key} style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 44, fontSize: 13, cursor: s.key === "read" ? "default" : "pointer" }}>
          <CheckInput checked={kept.includes(s.key)} disabled={s.key === "read"} onChange={() => setKept((k) => (k.includes(s.key) ? k.filter((x) => x !== s.key) : [...k, s.key]))} />
          {t(`settings.scope${s.stem}`)}
        </label>
      ))}
      <Actions label={t("settings.tokenNarrowSave")} pending={pending} disabled={!next.length || next.length === held.length} error={error} onCancel={onCancel} />
    </form>
  );
}
