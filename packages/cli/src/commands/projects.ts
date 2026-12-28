import { readFileSync, writeFileSync } from "node:fs";
import type { Command } from "commander";
import { plain, printJson, printRow } from "../output";
import { activeClient } from "../session";
import { confirmed } from "./confirm";

interface ProjectExport {
  fileName: string;
  yaml: string;
}

interface FilePlan {
  fingerprint: string;
  changes: boolean;
  items: {
    kind: string;
    environment: string | null;
    name: string;
    action: "create" | "change" | "none" | "blocked";
    changes: { path: string; from: string | null; to: string | null }[];
    notes: { code: string; path: string; message?: string }[];
    needs: { kind: string; name: string }[];
  }[];
  onlyHere: { ref: string; kind: string; environment: string; name: string; app: string | null }[];
}
interface FileResult {
  items: { kind: string; environment: string | null; name: string; status: string; problems: { paths: string[]; error: string }[]; warnings: string[] }[];
  deleted: { ref: string; kind: string; name: string; status: string; error?: string }[];
  complete: boolean;
}

const NOTES: Record<string, string> = {
  unknown: "there is no setting of this name",
  invalid: "this value is not accepted",
  hidden: "the file says <hidden> where a secret belongs",
  name_not_found: "the team has nothing of this name",
  name_ambiguous: "the team has more than one of this name",
  fixed: "this is not changed on something that exists already",
  by_hand: "a file does not change this",
  not_for_this: "this kind of app does not have the setting",
  duplicate: "the name stands for more than one thing",
  server_unknown: "the server is not in this team, choose one with --server",
  scan_off: "image scanning is turned off on this instance, so the rule for the image is left out",
};
const NEEDS: Record<string, string> = {
  variable: "variables without a value",
  buildArgument: "build arguments without a value",
  buildSecret: "build secrets without a value",
  user: "people without a password",
  secret: "to enter again",
  notIncluded: "not described by the file",
};
const ACTION = { create: "+ create", change: "~ change", none: "  no change to", blocked: "! cannot create" } as const;
const MAX_SHOWN = 120;
const shown = (v: string | null): string => (v === null ? "not set" : v.length > MAX_SHOWN ? `${v.slice(0, MAX_SHOWN)}... (${v.length} characters)` : v);
const placed = (i: { kind: string; environment: string | null; name: string }): string => `${i.kind} ${i.environment ? `${i.environment}/` : ""}${i.name}`;

/** The differences, one per line. What the file only names is said where something is still missing. */
export function formatFilePlan(p: FilePlan, remove: readonly string[]): string[] {
  const out: string[] = [];
  for (const i of p.items) {
    if (i.action === "none" && !i.notes.length && !i.needs.length) continue;
    out.push(`${ACTION[i.action]} ${placed(i)}`);
    for (const c of i.changes) out.push(`    ${c.path}: ${i.action === "create" ? "" : `${shown(c.from)} -> `}${shown(c.to)}`);
    for (const n of i.notes) out.push(`    not applied: ${n.path}, ${NOTES[n.code] ?? n.code}${n.message ? ` (${n.message})` : ""}`);
    for (const kind of [...new Set(i.needs.map((n) => n.kind))]) out.push(`    ${NEEDS[kind] ?? kind}: ${i.needs.filter((n) => n.kind === kind).map((n) => n.name).join(", ")}`);
  }
  for (const o of p.onlyHere) out.push(remove.includes(o.ref) ? `- DELETE ${o.kind} ${o.environment}/${o.app ? `${o.app}/` : ""}${o.name} (its volumes are kept)` : `  not in the file, stays: ${o.kind} ${o.environment}/${o.app ? `${o.app}/` : ""}${o.name} (${o.ref})`);
  return out;
}

export function formatFileResult(r: FileResult): string[] {
  return [
    ...r.items.filter((i) => i.status !== "unchanged").flatMap((i) => [`${i.status}: ${placed(i)}`, ...i.problems.map((p) => `    ${p.paths.length ? `${p.paths.join(", ")}: ` : ""}${p.error}`), ...(i.warnings.length ? ["    the repository is on another server now: enter the access for it again"] : [])]),
    ...r.deleted.map((d) => `${d.status === "failed" ? "not deleted" : d.status === "skipped" ? "not deleted, because something before it failed" : d.status}: ${d.kind} ${d.name}${d.error ? ` (${d.error})` : ""}`),
  ];
}

export function register(program: Command): void {
  const projects = program.command("projects").alias("project").description("Projects");

  projects
    .command("export <id>")
    .description("Write the settings of a project as one YAML file, to the terminal or with -o to a file. Values of variables and other secrets are not in it. The token needs the scope read:secrets")
    .option("-o, --output <file>", "write to this file (an existing one is replaced)")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { output?: string; json?: boolean }) => {
      const r = await activeClient().client.requestRaw<ProjectExport>("GET", `/projects/${encodeURIComponent(id)}/export`);
      if (opts.output) {
        writeFileSync(opts.output, r.yaml);
        process.stderr.write(`Saved to ${plain(opts.output)}. Read it before you share it.\n`);
      } else if (opts.json) printJson(r);
      // a pipe gets the file byte for byte, a terminal without control characters
      else process.stdout.write(process.stdout.isTTY ? plain(r.yaml) : r.yaml);
    });

  projects
    .command("apply <id> <file>")
    .description("Bring a project to the settings of a file made by `projects export`. Shows the differences and asks before it writes. Nothing is deployed, and what the file does not name stays")
    .option("--server <id>", "server for new apps and databases whose own server is not in this team")
    .option("--delete <ref>", "also delete this app, database or task that is not in the file, e.g. app:<id>; repeatable. Its volumes are kept", (v: string, all: string[]) => [...all, v], [] as string[])
    .option("--plan", "only show the differences. Exit code 2 when there is something to write, or something the file has and cannot be written")
    .option("-y, --yes", "do not ask")
    .option("--json", "output as JSON")
    .action(async (id: string, path: string, opts: { server?: string; delete: string[]; plan?: boolean; yes?: boolean; json?: boolean }) => {
      const { client } = activeClient();
      const input = { projectId: id, file: readFileSync(path, "utf8"), ...(opts.server ? { serverId: opts.server } : {}) };
      const plan = await client.requestRaw<FilePlan>("POST", "/project-file/plan", input);
      const unknown = opts.delete.filter((ref) => !plan.onlyHere.some((o) => o.ref === ref));
      if (unknown.length) throw new Error(`nothing was changed: only what is not in the file can be deleted, and that is not so for ${plain(unknown.join(", "))}`);
      const lines = formatFilePlan(plan, opts.delete);
      const work = plan.changes || opts.delete.length > 0;
      const differs = work || plan.items.some((i) => i.action === "blocked" || i.notes.length > 0);
      if (opts.plan || !work) {
        if (opts.json) printJson(plan);
        else for (const l of [...lines, ...(work ? [] : ["There is nothing to write."])]) printRow(l);
        if (opts.plan && differs) process.exitCode = 2;
        else if (plan.items.some((i) => i.action === "blocked")) process.exitCode = 1;
        return;
      }
      await confirmed(lines, opts);
      const result = await client.requestRaw<FileResult>("POST", "/project-file/apply", { ...input, fingerprint: plan.fingerprint, delete: opts.delete });
      if (opts.json) printJson(result);
      else for (const l of formatFileResult(result)) printRow(l);
      if (!result.complete) process.exitCode = 1;
    });
}
