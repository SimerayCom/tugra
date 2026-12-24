"use client";

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { Field, Select, TextInput, useFieldId } from "./form";
import { Btn, SectionCard } from "./ui";
import { TERMINAL_PRE_STYLE } from "../lib/terminal-theme";
import { LevelLog } from "./level-log";

/** The windows offered (hours back from now); the store keeps 7 days. */
const WINDOWS = [1, 6, 24, 72, 168] as const;

/**
 * Search the app's stored logs: every line its containers wrote in the last 7 days, kept on its server across deploys, restarts and
 * moves (the live view only has the current container). A window, a literal text, the newest lines first in view.
 */
export function LogHistoryCard({ id }: { id: string }) {
  const t = useT();
  const textId = useFieldId("lh-q");
  const winId = useFieldId("lh-win");
  const [q, setQ] = useState("");
  const [hours, setHours] = useState<string>("24");
  const search = useMutation({
    mutationFn: () => api.getAppLogHistory(id, { since: new Date(Date.now() - Number(hours) * 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z"), q: q.trim() || undefined, limit: 1000 }),
  });
  const r = search.data;
  const lines = r?.output ? r.output.replace(/\n$/, "").split("\n") : [];

  return (
    <SectionCard title={t("apps.logHistory")} desc={t("apps.logHistoryDesc")}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          search.mutate();
        }}
        style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}
      >
        <Field label={t("apps.logHistoryText")} htmlFor={textId} style={{ flex: "2 1 220px", minWidth: 0 }}>
          <TextInput id={textId} mono value={q} placeholder={t("apps.logHistoryTextPlaceholder")} onChange={(e) => setQ(e.target.value)} spellCheck={false} />
        </Field>
        <Field label={t("apps.logHistoryWindow")} htmlFor={winId} style={{ flex: "1 1 140px", minWidth: 0 }}>
          <Select id={winId} value={hours} onChange={(v) => setHours(v)} options={WINDOWS.map((h) => ({ value: String(h), label: t(`apps.logHistoryWindow_${h}`) }))} />
        </Field>
        <Btn type="submit" loading={search.isPending}>
          {t("apps.logHistorySearch")}
        </Btn>
      </form>
      {r && !r.stored && <p style={{ fontSize: 13, color: "var(--c-tx3)", margin: "12px 0 0" }}>{t("apps.logHistoryNone")}</p>}
      {r && r.stored && lines.length === 0 && <p style={{ fontSize: 13, color: "var(--c-tx3)", margin: "12px 0 0" }}>{t("apps.logHistoryNoMatch")}</p>}
      {lines.length > 0 && (
        <>
          <p style={{ fontSize: 12.5, color: "var(--c-tx3)", margin: "12px 0 6px" }}>{t("apps.logHistoryCount", { n: lines.length })}</p>
          <pre className="mono" style={{ ...TERMINAL_PRE_STYLE, maxHeight: 480 }}><LevelLog text={lines.join("\n")} /></pre>
        </>
      )}
    </SectionCard>
  );
}
