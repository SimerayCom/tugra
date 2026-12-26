"use client";

import { useState, type CSSProperties } from "react";
import { useI18n } from "../i18n/provider";
import { emitToast } from "../lib/toast-bus";
import { Select } from "./form";

/** The language of the panel, each under its own name. Nothing where there is only one on offer. */
export function LanguageSelect({ id, label, hint, style }: { id: string; label: string; hint?: string; style?: CSSProperties }) {
  const { t, lang, languages, setLang } = useI18n();
  const [loading, setLoading] = useState(false);
  if (languages.length < 2) return null;

  const choose = async (next: string) => {
    setLoading(true);
    try {
      await setLang(next);
    } catch {
      emitToast(t("common.language.failed"), "error");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={style}>
      <label htmlFor={id} style={{ display: "block", fontWeight: 600, fontSize: 13 }}>{label}</label>
      {hint && <div style={{ fontSize: 12, color: "var(--c-tx3)", margin: "2px 0 0" }}>{hint}</div>}
      <Select id={id} value={lang} disabled={loading} onChange={(v) => void choose(v)} options={languages.map((l) => ({ value: l.id, label: l.name }))} style={{ marginTop: 8 }} />
    </div>
  );
}

/** The same choice under the sign-in pages, for someone who cannot read the page yet. */
export function AuthLanguage() {
  const { t } = useI18n();
  return <LanguageSelect id="auth-language" label={t("common.language.title")} style={{ marginTop: 24 }} />;
}
