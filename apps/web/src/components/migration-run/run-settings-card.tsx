"use client";

import { useT } from "../../i18n/provider";
import type { MigrationRunView } from "../../lib/types";
import { ImportSettingsPanel } from "../import/settings-panel";
import { useRunConsent } from "./run-consent";

/** The run statuses whose import session can still read the source (a settled run's session may be gone: the panel then says it failed). */
const OPEN = new Set(["RUNNING", "WAITING", "PAUSED", "FAILED", "COMPLETED"]);

/** Show the settings of the move on its page: once the import made its apps, and while the run's source session can still be read. */
export const showRunSettings = (run: Pick<MigrationRunView, "sessionId" | "opId" | "dryRun" | "sourceKind" | "status">): boolean =>
  !!run.sessionId && !!run.opId && !run.dryRun && run.sourceKind === "coolify" && OPEN.has(run.status);

/**
 * The settings of the source on the run's own page, bound to the run's import (so tasks and backups carried here are held until the switch
 * like the ones the move carried itself). The move carries the scheduled tasks, the database backups and the tags on its own; what is left
 * here is what the owner decides (notification channels, S3 storages, shared variables, server cleanup, members).
 */
export function RunSettingsCard({ run }: { run: MigrationRunView }) {
  const t = useT();
  const show = showRunSettings(run);
  const consent = useRunConsent(run, { enabled: show && !run.inPlace });
  if (!show) return null;
  const classes = consent.data?.applies ? consent.data.classes : undefined;
  return (
    <div data-testid="run-settings">
      <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>{t("migrationRun.settings.intro")}</p>
      <ImportSettingsPanel sessionId={run.sessionId!} kind="coolify" opId={run.opId!} teamId={run.teamId} servers={[{ id: run.targetServerId, name: run.targetServerName ?? run.targetServerId }]} {...(classes ? { agentConsent: { classes } } : {})} />
    </div>
  );
}
