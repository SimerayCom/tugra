import type { Command } from "commander";
import { activeClient } from "../session";
import { formatTable, printJson, printLine, printRow } from "../output";
import type { AppPolicyShape, PolicyExceptionShape, PolicyImpactShape, Row } from "../client";

const WORDS: Record<AppPolicyShape["status"], string> = {
  compliant: "compliant",
  needs_change: "needs change",
  critical: "CRITICAL",
  unverifiable: "not evaluable offline",
};

/** `policy impact` as text (pure): the summary, then one block per app that is not compliant, with each rule, field and fix. */
export function formatImpact(r: PolicyImpactShape, opts: { all?: boolean } = {}): string[] {
  const out = [
    `Compose / tenant-isolation policy impact (read-only; generated ${r.generatedAt})`,
    `apps: ${r.summary.apps}  compliant: ${r.summary.compliant}  needs change: ${r.summary.needsChange}  critical: ${r.summary.critical}  not evaluable offline: ${r.summary.unverifiable}  existing before the policy: ${r.summary.legacy}`,
    r.graceEndsAt ? `warning grace window for existing apps ends: ${r.graceEndsAt}` : "no warning grace window is recorded (existing apps are enforced)",
    "Nothing is changed by this report: running containers are untouched; the policy applies at an app's next deploy.",
    "",
  ];
  for (const a of r.apps) {
    if (a.status === "compliant" && !opts.all) continue;
    out.push(`${WORDS[a.status]}  ${a.name} (${a.appId})  ${a.source}${a.legacy ? "  existing app" : "  new app"}`);
    for (const v of a.violations) out.push(`  [${v.severity}] ${v.rule} (${v.field}): ${v.message}`, `      fix: ${v.fix}`);
    for (const n of a.notes) out.push(`  note: ${n}`);
    for (const e of a.exceptions) out.push(`  exception ${e.id}: ${e.rules.join(", ")} until ${e.expiresAt} (${e.reason})`);
    out.push("");
  }
  return out;
}

export function formatExceptions(rows: PolicyExceptionShape[]): string {
  return formatTable(
    rows.map((e) => ({ id: e.id, app: e.appName ?? e.appId, rules: e.rules.join(","), status: e.status, expires: e.expiresAt, reason: e.reason })) as Row[],
    [
      { key: "id", header: "ID" },
      { key: "app", header: "APP" },
      { key: "rules", header: "RULES" },
      { key: "status", header: "STATUS" },
      { key: "expires", header: "EXPIRES" },
      { key: "reason", header: "REASON" },
    ],
  );
}

export function register(program: Command): void {
  const policy = program.command("policy").description("Compose / tenant-isolation policy: impact analysis and time-boxed exceptions (instance owner)");

  policy
    .command("impact")
    .description("READ-ONLY: evaluate every existing app against the policy (compliant / needs change / critical, with the rule, field and fix). Changes nothing, contacts no agent")
    .option("--app <id>", "only this app")
    .option("--all", "list compliant apps too")
    .option("--json", "output as JSON")
    .action(async (opts: { app?: string; all?: boolean; json?: boolean }) => {
      const r = await activeClient().client.getPolicyImpact(opts.app);
      if (opts.json) printJson(r);
      else for (const l of formatImpact(r, opts)) printRow(l);
    });

  policy
    .command("check <appId>")
    .description("The preflight of one app: which rules would block its next deploy and how to fix each")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const a = await activeClient().client.getAppPolicy(id);
      if (opts.json) printJson(a);
      else for (const l of formatImpact({ generatedAt: new Date().toISOString(), graceEndsAt: null, summary: { apps: 1, compliant: a.status === "compliant" ? 1 : 0, needsChange: a.status === "needs_change" ? 1 : 0, critical: a.status === "critical" ? 1 : 0, unverifiable: a.status === "unverifiable" ? 1 : 0, legacy: a.legacy ? 1 : 0 }, apps: [a] }, { all: true })) printRow(l);
    });

  const ex = policy.command("exceptions").description("Time-boxed exceptions for EXISTING apps (max 30 days, audited, never for a new app)");
  ex.command("list")
    .option("--json", "output as JSON")
    .action(async (opts: { json?: boolean }) => {
      const rows = await activeClient().client.listPolicyExceptions();
      if (opts.json) printJson(rows);
      else printLine(formatExceptions(rows));
    });
  ex.command("grant <appId>")
    .description("Excuse named CRITICAL rules for an existing app until the end of the period (1-30 days); records you, the reason and the expiry")
    .requiredOption("--rules <rules>", "comma-separated rule ids, e.g. docker-socket,host-bind")
    .requiredOption("--reason <text>", "why (at least 10 characters; kept in the audit log)")
    .requiredOption("--days <n>", "1 to 30")
    .option("--json", "output as JSON")
    .action(async (appId: string, opts: { rules: string; reason: string; days: string; json?: boolean }) => {
      const days = Number(opts.days);
      if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error("--days must be a whole number from 1 to 30 (there is no open-ended exception)");
      const e = await activeClient().client.grantPolicyException({ appId, rules: opts.rules.split(",").map((r) => r.trim()).filter(Boolean), reason: opts.reason, days });
      if (opts.json) printJson(e);
      else printLine(`exception ${e.id} for ${e.appName ?? e.appId}: ${e.rules.join(", ")} until ${e.expiresAt}`);
    });
  ex.command("revoke <id>")
    .action(async (id: string) => {
      await activeClient().client.revokePolicyException(id);
      printLine(`exception ${id} revoked`);
    });
}
