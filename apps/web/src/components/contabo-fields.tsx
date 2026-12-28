"use client";

import { useT } from "../i18n/provider";
import type { ContaboLogin } from "../lib/types";
import { Field, TextInput } from "./form";

export const CONTABO_FIELDS = ["clientId", "clientSecret", "apiUser", "apiPassword"] as const;
export const NO_CONTABO_LOGIN: ContaboLogin = { clientId: "", clientSecret: "", apiUser: "", apiPassword: "" };

/** The four values of a Contabo API login. */
export function ContaboFields({ idPrefix, value, onChange, required }: { idPrefix: string; value: ContaboLogin; onChange: (v: ContaboLogin) => void; required?: boolean }) {
  const t = useT();
  return (
    <>
      {CONTABO_FIELDS.map((f) => (
        <Field key={f} label={t(`cloudCredentials.contabo.${f}`)} htmlFor={`${idPrefix}-${f}`}>
          <TextInput id={`${idPrefix}-${f}`} type={f === "clientSecret" || f === "apiPassword" ? "password" : "text"} autoComplete="off" value={value[f]} onChange={(e) => onChange({ ...value, [f]: e.target.value })} required={required} />
        </Field>
      ))}
    </>
  );
}
