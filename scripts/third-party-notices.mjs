#!/usr/bin/env node
// Third-party notices for ONE image, from what that image really ships: its production npm packages (the output of
// `pnpm licenses list --prod --json`, run in the image's build stage, so platform-specific packages are the image's own) and,
// for the agent, its Go modules (`go list -deps -f '{{with .Module}}{{.Path}} {{.Version}} {{.Dir}}{{end}}' ./...`).
//
//   node scripts/third-party-notices.mjs --title "tugra-web" --pnpm-json licenses.json [--go-modules modules.txt] --out NOTICES.md
//
// Each package is listed with its version(s), declared license and homepage, then the texts its own files carry (LICENSE,
// COPYING, NOTICE; else the "License" section of its README), each distinct text once. A package that declares no license and
// carries no license text fails the run: nothing is guessed. KNOWN lists the few packages whose license is only stated in
// prose (checked by hand, with where it is stated).

import { readFileSync, readdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const KNOWN = {
  "pause@0.0.1": { license: "MIT", where: "the License section of its Readme.md" },
};
const TEXT_FILE = /^(licen[cs]e|copying|notice)([.-].*)?$/i;
const MAX_TEXT = 64 * 1024;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[++i];
  return out;
}

function readmeLicense(dir) {
  const readme = safeList(dir).find((f) => /^readme(\..*)?$/i.test(f));
  if (!readme) return null;
  const lines = readFileSync(join(dir, readme), "utf8").split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,6}\s*licen[cs]e\b/i.test(l.trim()));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,6}\s/.test(l.trim()));
  const text = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
  return text || null;
}

function safeList(dir) {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** The license and notice texts a package directory carries: [{ file, text }]. */
export function textsOf(dir) {
  const out = [];
  for (const f of safeList(dir)) {
    if (!TEXT_FILE.test(f)) continue;
    const p = join(dir, f);
    if (!statSync(p).isFile()) continue;
    out.push({ file: f, text: readFileSync(p, "utf8").slice(0, MAX_TEXT).trim() });
  }
  if (out.length === 0) {
    const fromReadme = readmeLicense(dir);
    if (fromReadme) out.push({ file: "README (License section)", text: fromReadme.slice(0, MAX_TEXT) });
  }
  return out;
}

/** Packages from `pnpm licenses list --json`: [{ name, versions, license, homepage, dirs }]. */
export function npmPackages(json) {
  const out = [];
  for (const [license, list] of Object.entries(json)) {
    for (const p of list) out.push({ name: p.name, versions: [...(p.versions ?? [])].sort(), license, homepage: p.homepage ?? "", dirs: p.paths ?? [] });
  }
  return out;
}

/** Modules from `go list -deps -f '{{with .Module}}{{.Path}} {{.Version}} {{.Dir}}{{end}}' ./...` (the main module has no version). */
export function goModules(text) {
  const seen = new Map();
  for (const line of text.split(/\r?\n/)) {
    const [path, version, dir] = line.trim().split(/\s+/);
    if (!path || !version || !dir) continue;
    seen.set(`${path}@${version}`, { name: path, versions: [version], license: "", homepage: `https://pkg.go.dev/${path}@${version}`, dirs: [dir] });
  }
  return [...seen.values()];
}

export function render(title, packages) {
  const problems = [];
  const texts = new Map(); // sha -> { text, names: [] }
  const rows = [];
  for (const p of [...packages].sort((a, b) => a.name.localeCompare(b.name))) {
    const key = `${p.name}@${p.versions[0] ?? ""}`;
    let license = p.license && p.license !== "Unknown" ? p.license : "";
    const found = p.dirs.flatMap((d) => textsOf(d));
    if (!license && KNOWN[key]) license = `${KNOWN[key].license} (stated in ${KNOWN[key].where})`;
    if (!license && found.length) license = "see its license text below";
    if (!license && !found.length) {
      problems.push(key);
      continue;
    }
    rows.push(`- **${p.name}** ${p.versions.join(", ")} — ${license}${p.homepage ? ` — ${p.homepage}` : ""}`);
    for (const t of found) {
      const sha = createHash("sha256").update(t.text).digest("hex");
      if (!texts.has(sha)) texts.set(sha, { text: t.text, names: [] });
      const n = texts.get(sha).names;
      if (!n.includes(p.name)) n.push(p.name);
    }
  }
  if (problems.length) throw new Error(`no license declared and no license text found for: ${problems.join(", ")}`);
  const body = [
    `# Third-party notices: ${title}`,
    "",
    `This image includes the following third-party software (${rows.length} packages). Each keeps its own license; the`,
    "texts the packages carry follow the list. Tugra's own license is in LICENSE (AGPL-3.0) and agent/LICENSE (MIT).",
    "",
    ...rows,
    "",
    "## License and notice texts",
  ];
  for (const { text, names } of [...texts.values()].sort((a, b) => a.names[0].localeCompare(b.names[0]))) {
    body.push("", `### ${names.join(", ")}`, "", "```", text.replace(/```/g, "'''"), "```");
  }
  return body.join("\n") + "\n";
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  try {
    if (!args.title || !args.out || (!args["pnpm-json"] && !args["go-modules"])) throw new Error("--title, --out and --pnpm-json and/or --go-modules are required");
    const packages = [
      ...(args["pnpm-json"] ? npmPackages(JSON.parse(readFileSync(args["pnpm-json"], "utf8"))) : []),
      ...(args["go-modules"] && existsSync(args["go-modules"]) ? goModules(readFileSync(args["go-modules"], "utf8")) : []),
    ];
    writeFileSync(args.out, render(args.title, packages));
    console.log(`third-party-notices: ${packages.length} packages written to ${args.out}`);
  } catch (e) {
    console.error(`third-party-notices: ${e.message}`);
    process.exit(1);
  }
}
