"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useT } from "../../i18n/provider";
import { Card } from "../ui";
import { ImportVolumeTransfers } from "../import-volume-transfers";
import { CutoverPanel } from "../cutover-panel";
import type { MigrationRunStepKey, MigrationRunView } from "../../lib/types";
import { Button } from "@/components/shadcn/button";

const started = (run: MigrationRunView, keys: MigrationRunStepKey[]) => run.steps.some((s) => keys.includes(s.key) && s.status !== "PENDING" && s.status !== "SKIPPED");

function Drawer({ title, note, children }: { title: string; note: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = `drawer-${title.replace(/\W+/g, "-")}`;
  return (
    <Card style={{ padding: 14 }}>
      <Button
        variant="ghost"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="h-auto min-h-11 w-full shrink cursor-pointer justify-start gap-2 p-0 text-left text-[13px] font-semibold whitespace-normal"
      >
        {open ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
        {title}
      </Button>
      {open && (
        <div id={id} style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 }}>{note}</p>
          {/* Read-only: a hand flip or transfer here would cross the point of no return without the run knowing it.
              A disabled fieldset turns every control inside into an inert one, whatever component renders it. */}
          <fieldset disabled data-testid="run-drawer-readonly" style={{ border: 0, margin: 0, padding: 0, minInlineSize: 0 }}>
            {children}
          </fieldset>
        </div>
      )}
    </Card>
  );
}

/** The existing per-operation panels, opened on demand once their steps started: the volume transfers and the
 *  SSL/DNS cutover table for the run's current import operation. They work on the same operation the run drives, so
 *  each carries a note that acting there by hand bypasses the guided flow's gates. */
export function RunDrawers({ run }: { run: MigrationRunView }) {
  const t = useT();
  if (!run.opId) return null;
  const showVolumes = started(run, ["DATA_SEED", "DATA_FINAL"]);
  const showCutover = started(run, ["CUTOVER", "OBSERVE", "FINALIZE"]) || started(run, ["DNS_PREPARE", "TLS_PREISSUE"]);
  if (!showVolumes && !showCutover) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {showVolumes && (
        <Drawer title={t("migrationRun.drawer.volumes")} note={t("migrationRun.drawer.bypass")}>
          <ImportVolumeTransfers opId={run.opId} />
        </Drawer>
      )}
      {showCutover && (
        <Drawer title={t("migrationRun.drawer.cutover")} note={t("migrationRun.drawer.bypass")}>
          <CutoverPanel opId={run.opId} />
        </Drawer>
      )}
    </div>
  );
}
