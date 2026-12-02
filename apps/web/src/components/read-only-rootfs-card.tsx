"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { Checkbox, ConfigCard, Field, Textarea, useSaveFeedback, useFieldId } from "./form";
import { Btn } from "./ui";

/** A writable path: absolute, plain characters, no `..` (the hub checks the same). */
const PATH_RE = /^(?!.*(?:^|\/)\.\.(?:\/|$))\/[A-Za-z0-9._/-]{1,200}$/;

/** Paths common frameworks write to at run time, offered as one-click additions. */
const SUGGESTIONS: Array<{ key: string; paths: string[] }> = [
  { key: "next", paths: ["/app/.next/cache"] },
  { key: "nginx", paths: ["/var/cache/nginx", "/var/run"] },
];

const parse = (raw: string): string[] => [...new Set(raw.split(/[\s,]+/).map((p) => p.trim()).filter(Boolean))];

/**
 * Hardening: run the container with a read-only root filesystem. It can still write to a fresh `/tmp`, its volumes and the paths listed
 * here (each emptied on every start). Applies at the next deploy; a deploy that fails its health check rolls back when that is on.
 */
export function ReadOnlyRootfsCard({ id, readOnlyRootfs, writablePaths, disabledReason }: {
  id: string;
  readOnlyRootfs: boolean;
  writablePaths: string[];
  /** Set for compose and swarm apps, where the option does not apply. */
  disabledReason?: string | null;
}) {
  const t = useT();
  const qc = useQueryClient();
  const feedback = useSaveFeedback("apps.saved");
  const pathsId = useFieldId("rofs-paths");
  const [on, setOn] = useState(readOnlyRootfs);
  const [raw, setRaw] = useState(writablePaths.join("\n"));
  const paths = parse(raw);
  const bad = paths.filter((p) => !PATH_RE.test(p));
  const dirty = on !== readOnlyRootfs || paths.join("\n") !== writablePaths.join("\n");

  const save = useMutation({
    mutationFn: () => api.setAppReadOnlyRootfs(id, on, paths),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    ...feedback,
  });

  const add = (more: string[]) => setRaw(parse([raw, ...more].join("\n")).join("\n"));

  return (
    <ConfigCard title={t("apps.rofsTitle")} desc={t("apps.rofsDesc")} dirty={dirty} saving={save.isPending} onSave={() => save.mutate()} saveDisabled={!!disabledReason || bad.length > 0 || paths.length > 16}>
      {disabledReason ? (
        <p style={{ fontSize: 13, color: "var(--c-tx3)", margin: 0 }}>{disabledReason}</p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <Checkbox checked={on} onChange={setOn} label={t("apps.rofsEnable")} />
          {on && (
            <>
              <Field
                label={t("apps.rofsPaths")}
                htmlFor={pathsId}
                hint={t("apps.rofsPathsHint")}
                error={bad.length ? t("apps.rofsPathBad", { path: bad[0] }) : paths.length > 16 ? t("apps.rofsTooMany") : undefined}
              >
                <Textarea id={pathsId} mono rows={3} value={raw} placeholder="/app/.next/cache" spellCheck={false} onChange={(e) => setRaw(e.target.value)} />
              </Field>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <span style={{ fontSize: 12.5, color: "var(--c-tx3)" }}>{t("apps.rofsSuggest")}</span>
                {SUGGESTIONS.map((s) => (
                  <Btn key={s.key} variant="ghost" style={{ fontSize: 12.5 }} onClick={() => add(s.paths)}>
                    {t(`apps.rofsSuggest_${s.key}`)}
                  </Btn>
                ))}
              </div>
              <p style={{ fontSize: 12.5, color: "var(--c-tx3)", margin: 0 }}>{t("apps.rofsNote")}</p>
            </>
          )}
        </div>
      )}
    </ConfigCard>
  );
}
