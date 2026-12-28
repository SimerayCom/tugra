import { writeFileSync } from "node:fs";
import type { Command } from "commander";
import { plain, printJson } from "../output";
import { activeClient } from "../session";

interface ProjectExport {
  fileName: string;
  yaml: string;
}

export function register(program: Command): void {
  const projects = program.command("projects").alias("project").description("Projects");

  projects
    .command("export <id>")
    .description("Write the settings of a project as one YAML file, to the terminal or with -o to a file. Values of variables and other secrets are not in it")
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
}
