import { readFileSync } from "node:fs";
import * as readline from "node:readline";
import type { Command } from "commander";
import { activeClient } from "../session";
import { oneLine, printJson, printLine, printTable } from "../output";
import { typedName } from "./confirm";
import type { ServiceDomainRow, TugraClient } from "../client";

/** The hub stores hostnames lowercased without a trailing dot; compare them the same way. */
const host = (h: string): string => h.trim().replace(/\.+$/, "").toLowerCase();

function parsePort(word: string): number {
  const n = /^\d+$/.test(word) ? Number(word) : 0;
  if (n < 1 || n > 65535) throw new Error(`port must be a number from 1 to 65535, not ${JSON.stringify(word)}`);
  return n;
}

/** Read a PEM file. The argument is never echoed when it looks like the PEM itself. */
function readPem(value: string, flag: "--cert" | "--key"): string {
  if (value.includes("-----BEGIN") || value.includes("\n")) throw new Error(`${flag} takes a file path, not the PEM text itself`);
  try {
    return readFileSync(value, "utf8");
  } catch (e) {
    // one line of base64 may be the key without its header
    if (/^[A-Za-z0-9+/=]{64,}$/.test(value)) throw new Error(`${flag} takes a file path; the value given is not a readable file`);
    throw new Error(`${flag}: cannot read ${value}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export interface CertRemoveDeps {
  client: Pick<TugraClient, "getApp" | "clearAppCert">;
  /** Ask the person to type something; only used when --yes is absent. */
  ask: (question: string) => Promise<string>;
  interactive: boolean;
}

/** Remove the uploaded certificate (it leaves the proxy at once), after the app's name is typed or `--yes`.
 *  False when nothing is uploaded: nothing is sent. */
export async function runCertRemove(deps: CertRemoveDeps, id: string, opts: { yes?: boolean }): Promise<boolean> {
  const app = await deps.client.getApp(id);
  if (!app.hasCustomCert && app.certType !== "custom") return false;
  if (!opts.yes) {
    if (!deps.interactive) throw new Error("refusing to remove the certificate without confirmation: run this in a terminal, or pass --yes");
    const typed = await deps.ask(`Type the app name (${oneLine(String(app.name))}) to confirm removing its certificate: `);
    if (!typedName(typed, String(app.name))) throw new Error("confirmation did not match the app name — nothing was sent");
  }
  await deps.client.clearAppCert(id);
  return true;
}

function ask(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

export function register(program: Command): void {
  const apps = program.commands.find((c) => c.name() === "apps") ?? program.command("apps").description("Manage applications");

  // ── extra domains ──
  const extra = apps.command("extra-domains").description("Additional hostnames served next to the app's primary domain (classic and compose apps)");
  extra
    .command("ls <id>")
    .description("List the app's extra domains")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const domains = (await activeClient().client.getApp(id)).extraDomains;
      if (opts.json) printJson(domains);
      else printTable(domains.map((hostname) => ({ hostname })), [{ key: "hostname", header: "HOSTNAME" }]);
    });
  const reportExtra = (json: boolean | undefined, changed: boolean, domains: string[], text: string) => {
    if (json) printJson({ ok: true, changed, domains });
    else printLine(text);
  };
  extra
    .command("add <id> <domains...>")
    .description("Add extra domains, keeping the current ones. Applied on the next deploy")
    .option("--json", "output as JSON")
    .action(async (id: string, words: string[], opts: { json?: boolean }) => {
      const { client } = activeClient();
      const current = (await client.getApp(id)).extraDomains;
      const have = new Set(current.map(host));
      const added = [...new Set(words.map(host))].filter((h) => h && !have.has(h));
      if (!added.length) return reportExtra(opts.json, false, current, `nothing changed: app ${id} already has these extra domains`);
      const next = [...current, ...added];
      await client.setAppExtraDomains(id, next);
      reportExtra(opts.json, true, next, `added ${added.join(", ")} to app ${id} (${next.length} total, applied on next deploy)`);
    });
  extra
    .command("rm <id> <domains...>")
    .description("Remove extra domains, keeping the others. Applied on the next deploy")
    .option("--json", "output as JSON")
    .action(async (id: string, words: string[], opts: { json?: boolean }) => {
      const { client } = activeClient();
      const current = (await client.getApp(id)).extraDomains;
      const have = new Set(current.map(host));
      const drop = new Set(words.map(host));
      const missing = [...drop].filter((h) => !have.has(h));
      if (missing.length) throw new Error(`not an extra domain of this app: ${missing.join(", ")} — nothing changed`);
      const next = current.filter((h) => !drop.has(host(h)));
      await client.setAppExtraDomains(id, next);
      reportExtra(opts.json, true, next, `removed ${[...drop].join(", ")} from app ${id} (${next.length} left, applied on next deploy)`);
    });

  // ── compose service domains ──
  const services = apps.command("service-domains").description("Compose apps: route a service (on a container port) to its own hostname");
  const reportRows = (json: boolean | undefined, changed: boolean, domains: ServiceDomainRow[], text: string) => {
    if (json) printJson({ ok: true, changed, domains });
    else printLine(text);
  };
  services
    .command("ls <id>")
    .description("List the service domains")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const rows = await activeClient().client.getAppServiceDomains(id);
      if (opts.json) printJson(rows);
      else
        printTable(rows.map((r) => ({ ...r })), [
          { key: "service", header: "SERVICE" },
          { key: "hostname", header: "HOSTNAME" },
          { key: "port", header: "PORT" },
        ]);
    });
  services
    .command("set <id> <service> <hostname> <port>")
    .description("Route a hostname to a service, keeping the other rows (a hostname already listed is changed). Applied on the next deploy")
    .option("--json", "output as JSON")
    .action(async (id: string, service: string, hostname: string, port: string, opts: { json?: boolean }) => {
      const row: ServiceDomainRow = { service, hostname: host(hostname), port: parsePort(port) };
      const { client } = activeClient();
      const current = await client.getAppServiceDomains(id);
      const old = current.find((r) => host(r.hostname) === row.hostname);
      if (old && old.service === row.service && old.port === row.port) {
        return reportRows(opts.json, false, current, `nothing changed: ${row.hostname} already routes to ${service}:${row.port}`);
      }
      const next = old ? current.map((r) => (r === old ? row : r)) : [...current, row];
      await client.setAppServiceDomains(id, next);
      reportRows(opts.json, true, next, `${row.hostname} now routes to ${service}:${row.port} on app ${id} (applied on next deploy)`);
    });
  services
    .command("rm <id> <hostnames...>")
    .description("Remove service domains by hostname, keeping the others. Applied on the next deploy")
    .option("--json", "output as JSON")
    .action(async (id: string, words: string[], opts: { json?: boolean }) => {
      const { client } = activeClient();
      const current = await client.getAppServiceDomains(id);
      const have = new Set(current.map((r) => host(r.hostname)));
      const drop = new Set(words.map(host));
      const missing = [...drop].filter((h) => !have.has(h));
      if (missing.length) throw new Error(`no service domain ${missing.join(", ")} — nothing changed`);
      const next = current.filter((r) => !drop.has(host(r.hostname)));
      await client.setAppServiceDomains(id, next);
      reportRows(opts.json, true, next, `removed ${[...drop].join(", ")} from app ${id} (${next.length} left, applied on next deploy)`);
    });

  // ── uploaded certificate ──
  const cert = apps.command("cert").description("The app's own TLS certificate (used instead of an automatic one)");
  cert
    .command("show <id>")
    .description("Show the certificate status (never the certificate or key)")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const a = await activeClient().client.getApp(id);
      const status = { domain: a.domain, certType: a.certType, uploaded: a.hasCustomCert, certDomains: a.certDomains, notAfter: a.certNotAfter };
      if (opts.json) return printJson(status);
      printLine(`domain: ${a.domain ?? "none"}  certificate type: ${a.certType ?? "none"}`);
      if (a.hasCustomCert) printLine(`uploaded certificate: valid for ${a.certDomains.join(", ")} until ${a.certNotAfter ?? "?"}`);
      else printLine("no uploaded certificate");
    });
  cert
    .command("upload <id>")
    .description("Upload a certificate chain and its private key from PEM files. Applied on the next deploy")
    .requiredOption("--cert <file>", "PEM file with the certificate (and intermediates)")
    .requiredOption("--key <file>", "PEM file with the private key")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { cert: string; key: string; json?: boolean }) => {
      const certPem = readPem(opts.cert, "--cert");
      const keyPem = readPem(opts.key, "--key");
      const res = await activeClient().client.setAppCert(id, certPem, keyPem);
      if (opts.json) printJson(res);
      else printLine(`certificate stored for app ${id}: valid for ${res.domains.join(", ")} until ${res.notAfter} (applied on next deploy)`);
    });
  cert
    .command("rm <id>")
    .description("Remove the uploaded certificate. It leaves the proxy at once; asks you to type the app name unless --yes (admin scope)")
    .option("--yes", "confirm without being asked (you mean this app)")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { yes?: boolean; json?: boolean }) => {
      const removed = await runCertRemove({ client: activeClient().client, ask, interactive: !!process.stdin.isTTY }, id, opts);
      if (opts.json) printJson({ ok: true, changed: removed });
      else printLine(removed ? `uploaded certificate removed from app ${id}; deploy the app to issue the automatic one` : `nothing changed: app ${id} has no uploaded certificate`);
    });
}
