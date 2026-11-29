import { base, fields, s, type EventTemplate } from "../event";
import type { MsgLevel } from "../rendered-message";

/**
 * migration_run_waiting | migration_run_failed | migration_run_stuck | migration_run_completed | migration_campaign_held: the move off
 * Coolify needs the owner, or finished a server. ctx: runId, server (the Tugra server name), wait (approval | operator | session),
 * campaign (label), campaignId, hold (a campaign hold code), reason (`auth-lost` on a stuck run paused for lost rights). Names and stable codes only; the sentence comes from the locale, never a code.
 */
const HOLDS = new Set(["run-failed", "run-paused", "run-ended", "dry-run-pending", "start-refused"]);
const WAITS = new Set(["approval", "operator", "session"]);

export const migrationRunTemplate: EventTemplate = {
  render(ev, env) {
    const c = ev.ctx;
    const server = s(c, "server") || env.t("migrationRun.aServer");
    const campaign = s(c, "campaign");
    const runId = s(c, "runId");
    const params = { server, campaign };
    let kind: "waiting" | "failed" | "stuck" | "completed" | "held";
    let summaryKey: string;
    let level: MsgLevel;
    switch (ev.type) {
      case "migration_run_failed":
        kind = "failed";
        summaryKey = "migrationRun.failed.summary";
        level = "failure";
        break;
      case "migration_run_stuck":
        kind = "stuck";
        // a run paused because the person who started it lost the rights it needs is not a long wait: it says so
        summaryKey = s(c, "reason") === "auth-lost" ? "migrationRun.stuck.authLost" : "migrationRun.stuck.summary";
        level = "warning";
        break;
      case "migration_run_completed":
        kind = "completed";
        summaryKey = "migrationRun.completed.summary";
        level = "success";
        break;
      case "migration_campaign_held": {
        kind = "held";
        const hold = s(c, "hold");
        summaryKey = `migrationRun.held.${HOLDS.has(hold) ? hold : "other"}`;
        level = "warning";
        break;
      }
      default: {
        kind = "waiting";
        const wait = s(c, "wait");
        summaryKey = `migrationRun.waiting.${WAITS.has(wait) ? wait : "operator"}`;
        level = "warning";
      }
    }
    const campaignUrl = campaign ? `${env.webBaseUrl}/import/runs/campaign?c=${encodeURIComponent(campaign)}` : "";
    const runUrl = runId ? `${env.webBaseUrl}/import/runs/${encodeURIComponent(runId)}` : "";
    return base(ev, {
      level,
      title: env.t(`migrationRun.${kind}.title`, params),
      summary: env.t(summaryKey, params),
      critical: kind === "failed",
      fields: fields([
        { label: env.t("migrationRun.field.server"), value: s(c, "server"), inline: true },
        { label: env.t("migrationRun.field.campaign"), value: campaign, inline: true },
      ]),
      links: [
        ...(runUrl ? [{ label: env.t("migrationRun.link.openRun"), url: runUrl }] : []),
        ...(campaignUrl ? [{ label: env.t("migrationRun.link.openCampaign"), url: campaignUrl }] : []),
      ],
    });
  },
};
