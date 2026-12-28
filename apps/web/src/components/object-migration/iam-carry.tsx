"use client";

import { useState } from "react";
import { useT } from "../../i18n/provider";
import { Btn, SectionCard } from "../ui";
import { Checkbox } from "../form";
import { isLive } from "../../lib/object-migration";
import type { ObjectIamError, ObjectIamKind, ObjectMigrationView } from "../../lib/types";

/** Literal keys so static key-usage checks keep working. */
const KIND_KEY: Record<ObjectIamKind, string> = {
  users: "objectMigration.iam.users",
  groups: "objectMigration.iam.groups",
  policies: "objectMigration.iam.policies",
  svcaccts: "objectMigration.iam.serviceAccounts",
};
const ERROR_KEY: Record<ObjectIamError, string> = {
  "no-agent-image": "objectMigration.iam.error.no-agent-image",
  "no-tool": "objectMigration.iam.error.no-tool",
  "export-src": "objectMigration.iam.error.export-src",
  "export-dst": "objectMigration.iam.error.export-dst",
  unreadable: "objectMigration.iam.error.unreadable",
  conflicts: "objectMigration.iam.error.conflicts",
  import: "objectMigration.iam.error.import",
  verify: "objectMigration.iam.error.verify",
  helper: "objectMigration.iam.error.helper",
  incomplete: "objectMigration.iam.error.incomplete",
};
const KINDS = Object.keys(KIND_KEY) as ObjectIamKind[];

/** The optional step: users, groups, policies and service accounts. Off until it is ticked; a check comes before a move. */
export function IamCarry({ m, busy, running, onCheck, onMove }: { m: ObjectMigrationView; busy: boolean; running: "check" | "move" | null; onCheck: () => void; onMove: (overwrite: boolean) => void }) {
  const t = useT();
  const [on, setOn] = useState(false);
  // the tick belongs to the check it was given for: a new check asks again
  const [overwriteFor, setOverwriteFor] = useState<string | null>(null);
  const iam = m.iam ?? null;
  if (!m.canWrite && !iam) return null;
  const kinds = iam?.kinds ?? null;
  const total = kinds ? KINDS.reduce((n, k) => n + kinds[k].total, 0) : 0;
  const conflicts = kinds ? KINDS.reduce((n, k) => n + kinds[k].conflicts, 0) : 0;
  const blocked = busy || isLive(m);
  const overwrite = !!iam && overwriteFor === iam.checkedAt;
  // the list on screen was just moved: another move starts with a new check
  const done = !!iam?.movedAt && !iam.error && iam.movedAt === iam.checkedAt;
  return (
    <SectionCard title={t("objectMigration.iam.title")} desc={t("objectMigration.iam.hint")} style={{ padding: 16, marginBottom: 0 }}>
      {m.canWrite && !iam && <Checkbox checked={on} onChange={setOn} label={t("objectMigration.iam.optIn")} />}
      {iam?.error && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginBottom: 8 }}>{t(ERROR_KEY[iam.error] ?? "objectMigration.iam.error.incomplete")}</div>}
      {iam?.movedAt && !iam.error && <div style={{ fontSize: 12, color: "var(--c-g)", marginBottom: 8 }}>{t("objectMigration.iam.moved")}</div>}
      {kinds && total === 0 && <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 8px" }}>{t("objectMigration.iam.nothing")}</p>}
      {kinds && total > 0 && (
        <ul style={{ margin: "0 0 10px", paddingLeft: 18, fontSize: 12 }}>
          {KINDS.filter((k) => kinds[k].total > 0).map((k) => (
            <li key={k} style={{ wordBreak: "break-word" }}>
              {t(KIND_KEY[k], { n: kinds[k].total })}
              {!done && kinds[k].conflicts > 0 && <span style={{ color: "var(--c-am)" }}> ({t("objectMigration.iam.existing", { n: kinds[k].conflicts })})</span>}
              {kinds[k].names.length > 0 && (
                <div style={{ color: "var(--c-tx3)" }}>
                  {kinds[k].names.map((x, i) => (
                    <span key={`${x.name}-${i}`}>
                      {i > 0 && ", "}
                      <span className="mono">{x.name}</span>
                      {!done && x.exists && <span style={{ color: "var(--c-am)" }}> ({t("objectMigration.iam.exists")})</span>}
                    </span>
                  ))}
                  {kinds[k].total > kinds[k].names.length && <span> {t("objectMigration.iam.more", { n: kinds[k].total - kinds[k].names.length })}</span>}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {(iam?.skippedServiceAccounts ?? 0) > 0 && <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 8px" }}>{t("objectMigration.iam.skipped", { n: iam!.skippedServiceAccounts })}</p>}
      {total > 0 && m.buckets.some((b) => b.selected && b.srcBucket !== b.dstBucket) && <p style={{ fontSize: 12, color: "var(--c-am)", margin: "0 0 8px" }}>{t("objectMigration.iam.renamed")}</p>}
      {m.canWrite && !done && conflicts > 0 && (
        <div style={{ marginBottom: 10 }}>
          <p style={{ fontSize: 12, color: "var(--c-am)", margin: "0 0 6px" }}>{t("objectMigration.iam.conflictWarn")}</p>
          <Checkbox checked={overwrite} onChange={(v) => setOverwriteFor(v && iam ? iam.checkedAt : null)} label={t("objectMigration.iam.overwrite")} />
        </div>
      )}
      {m.canWrite && (on || iam) && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: iam ? 0 : 10 }}>
          {total > 0 && !done && (
            <Btn onClick={() => onMove(conflicts > 0 && overwrite)} disabled={blocked || (conflicts > 0 && !overwrite)} loading={running === "move"}>
              {running === "move" ? t("objectMigration.iam.moving") : t("objectMigration.iam.move")}
            </Btn>
          )}
          <Btn variant={total > 0 && !done ? "ghost" : "primary"} onClick={onCheck} disabled={blocked} loading={running === "check"}>
            {running === "check" ? t("objectMigration.iam.checking") : iam ? t("objectMigration.iam.checkAgain") : t("objectMigration.iam.check")}
          </Btn>
        </div>
      )}
    </SectionCard>
  );
}
