import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * settle-migration.ts closes the record of a migration that was cut off. It relies on two things every migration must keep:
 * it is applied whole or not at all, and when it was applied the schema shows it (or running it twice does no harm).
 */
const DIR = join(__dirname, "..", "..", "prisma", "migrations");
const migrations = readdirSync(DIR).filter((d) => statSync(join(DIR, d)).isDirectory()).sort();
/** Without comments, function bodies and text values: what is left are the statements. */
const statements = (name: string) =>
  readFileSync(join(DIR, name, "migration.sql"), "utf8")
    .replace(/--.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, "''")
    .replace(/'(?:[^']|'')*'/g, "''")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

/** Data only, and written so that a second run finds nothing left to do. Add to this list only after checking exactly that. */
const RUNS_TWICE = [
  "20260710060000_server_capabilities_backfill",
  "20260711190711_backfill_logs_capability",
  "20261103100000_cleanup_default_on",
  "20261211070000_clear_import_source_tags",
  "20261212170200_move_parent_backfill",
];
const SHOWS = /^(CREATE\s+(UNIQUE\s+)?(TABLE|INDEX|TYPE|TRIGGER|SEQUENCE)|CREATE\s+(OR\s+REPLACE\s+)?FUNCTION|ALTER\s+TYPE|ALTER\s+TABLE[\s\S]*\b(ADD|ALTER|RENAME|SET)\b|ALTER\s+TABLE[\s\S]*\bDROP\s+COLUMN\b)/i;

describe("a migration that is cut off can be told from one that went through", () => {
  it("there is something to look at", () => expect(migrations.length).toBeGreaterThan(300));
  it("every migration is one transaction: none steers transactions itself or uses what can not run in one", () => {
    const bad = migrations.filter((m) => statements(m).some((s) => /^(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|SAVEPOINT|VACUUM|ALTER\s+SYSTEM)\b|\bCONCURRENTLY\b/i.test(s)));
    expect(bad).toEqual([]);
  });
  it("every migration leaves something new in the schema, or is known to do no harm when it runs twice", () => {
    expect(migrations.filter((m) => !statements(m).some((s) => SHOWS.test(s)))).toEqual(RUNS_TWICE);
  });
});
