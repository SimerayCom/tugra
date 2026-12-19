"use client";

import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { useToast } from "../toast";
import { Field, Select, TextInput } from "../form";
import { Btn } from "../ui";

export interface ComposeDump {
  service: string;
  dump: string;
  restore: string;
}

/**
 * Commands for the common database images, reading the credentials from the container's own environment (the variables the
 * official images are configured with), so no password is ever written into Tugra.
 */
export const DUMP_TEMPLATES: Record<string, { label: string; dump: string; restore: string }> = {
  postgres: { label: "PostgreSQL", dump: 'pg_dumpall -U "${POSTGRES_USER:-postgres}"', restore: 'psql -U "${POSTGRES_USER:-postgres}" -d postgres' },
  mysql: { label: "MySQL", dump: 'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --all-databases --single-transaction', restore: 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' },
  mariadb: { label: "MariaDB", dump: 'mariadb-dump -uroot -p"$MARIADB_ROOT_PASSWORD" --all-databases --single-transaction', restore: 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"' },
  mongodb: {
    label: "MongoDB",
    dump: 'mongodump --archive -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin',
    restore: 'mongorestore --archive --drop -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin',
  },
};

/** A compose app's database dumps: the whole list is saved at once (an empty list turns them off). */
export function ComposeDumpsEditor({ appId, dumps, services }: { appId: string; dumps: ComposeDump[]; services: string[] }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [rows, setRows] = useState<ComposeDump[]>(dumps);
  // reset to the stored list when it changes (by content: the caller may hand a new but equal array on every render)
  const stored = JSON.stringify(dumps);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setRows(JSON.parse(stored) as ComposeDump[]), [stored]);
  const save = useMutation({
    mutationFn: () => api.putComposeDumps(appId, rows.map((r) => ({ service: r.service.trim(), dump: r.dump.trim(), restore: r.restore.trim() }))),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["volBackupConfig", appId] });
      toast(t("backups.dumps.saved"), "success");
    },
  });
  const set = (i: number, patch: Partial<ComposeDump>) => setRows((rs) => rs.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  const listId = `dump-services-${appId}`;

  return (
    <div data-testid="compose-dumps" style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 10 }}>
      <strong style={{ fontSize: 13.5 }}>{t("backups.dumps.title")}</strong>
      <p style={{ margin: 0, fontSize: 12.5, color: "var(--c-tx2)", lineHeight: 1.5 }}>{t("backups.dumps.intro")}</p>
      <datalist id={listId}>
        {services.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
      {rows.map((r, i) => (
        <div key={i} style={{ display: "grid", gap: 8, padding: 10, border: "1px solid var(--c-bd)", borderRadius: "var(--r1)" }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <Field label={t("backups.dumps.service")} htmlFor={`dump-svc-${i}`} style={{ flex: "1 1 160px" }}>
              <TextInput id={`dump-svc-${i}`} list={listId} value={r.service} onChange={(e) => set(i, { service: e.target.value })} />
            </Field>
            <Field label={t("backups.dumps.template")} htmlFor={`dump-tpl-${i}`} style={{ flex: "1 1 160px" }}>
              <Select
                id={`dump-tpl-${i}`}
                value=""
                placeholder={t("backups.dumps.templateNone")}
                options={Object.entries(DUMP_TEMPLATES).map(([value, d]) => ({ value, label: d.label }))}
                onChange={(v) => DUMP_TEMPLATES[v] && set(i, { dump: DUMP_TEMPLATES[v].dump, restore: DUMP_TEMPLATES[v].restore })}
              />
            </Field>
            <Btn variant="ghost" onClick={() => setRows((rs) => rs.filter((_, n) => n !== i))} style={{ minHeight: 44 }}>
              {t("backups.dumps.remove")}
            </Btn>
          </div>
          <Field label={t("backups.dumps.dump")} htmlFor={`dump-cmd-${i}`}>
            <TextInput id={`dump-cmd-${i}`} mono value={r.dump} onChange={(e) => set(i, { dump: e.target.value })} />
          </Field>
          <Field label={t("backups.dumps.restore")} htmlFor={`dump-rst-${i}`} hint={t("backups.dumps.hint")}>
            <TextInput id={`dump-rst-${i}`} mono value={r.restore} onChange={(e) => set(i, { restore: e.target.value })} />
          </Field>
        </div>
      ))}
      {save.error && (
        <p role="alert" style={{ margin: 0, color: "var(--c-r)", fontSize: 12.5 }}>
          {save.error instanceof Error ? save.error.message : String(save.error)}
        </p>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Btn variant="ghost" onClick={() => setRows((rs) => [...rs, { service: services[0] ?? "", dump: "", restore: "" }])} disabled={rows.length >= 10} style={{ minHeight: 44 }}>
          {t("backups.dumps.add")}
        </Btn>
        <Btn onClick={() => save.mutate()} loading={save.isPending} style={{ minHeight: 44 }}>
          {t("backups.dumps.save")}
        </Btn>
      </div>
    </div>
  );
}
