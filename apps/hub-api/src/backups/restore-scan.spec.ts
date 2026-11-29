import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DUMP_REFUSED_EXIT, PG_RESTORE_SCAN_AWK, scannedPgRestoreLines } from "./restore-scan";

/** The scan run by the host's awk, as the restore runs it. */
function scan(sql: string, key = "KEY123") {
  const dir = mkdtempSync(join(tmpdir(), "tugra-scan-"));
  try {
    const flag = join(dir, "flag");
    const r = spawnSync("awk", ["-v", `flag=${flag}`, "-v", `key=${key}`, PG_RESTORE_SCAN_AWK], { input: sql, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
    return { code: r.status, out: r.stdout, err: r.stderr, flagged: existsSync(flag) && readFileSync(flag, "utf8").length > 0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// what pg_restore -f - prints for an ordinary database: quoting, comments, function bodies, COPY data that looks like commands
const BENIGN = [
  "--",
  "-- PostgreSQL database dump",
  "--",
  "SET statement_timeout = 0;",
  "SET client_encoding = 'UTF8';",
  "SET standard_conforming_strings = on;",
  "SELECT pg_catalog.set_config('search_path', '', false);",
  "BEGIN;",
  "CREATE FUNCTION public.f(x integer) RETURNS integer",
  "    LANGUAGE plpgsql",
  "    AS $_$",
  "BEGIN",
  "  -- copy rows from the program table",
  "  RETURN x + 1; -- 'quoted'",
  "END",
  "$_$;",
  "CREATE FUNCTION public.g() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;",
  "CREATE TABLE public.t (",
  "    id integer NOT NULL,",
  "    program text DEFAULT E'a\\\\b''c'::text,",
  '    "weird;name" text',
  ");",
  "COMMENT ON TABLE public.t IS 'it''s a /* not a comment */ table; really';",
  "CREATE VIEW public.v AS SELECT id FROM public.t WHERE program ~ '^\\d+$';",
  'COPY public.t (id, program, "weird;name") FROM stdin;',
  "1\tcopy files from program X\t\\\\! not a command",
  "2\t'unbalanced\t$$",
  "\\.",
  "SELECT pg_catalog.setval('public.t_id_seq', 2, true);",
  "/* block /* nested */ still */ SELECT 1;",
  "COMMIT;",
  "",
].join("\n");

describe("the restore scan of a foreign PostgreSQL dump (R37)", () => {
  it("passes an ordinary dump through byte for byte", () => {
    const r = scan(BENIGN);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.flagged).toBe(false);
    expect(r.out).toBe(BENIGN);
  });

  it("puts its own key on pg_dump's restrict line and drops the unrestrict line, so psql refuses every client command after it", () => {
    const r = scan("\\restrict fromTheDump1\nSELECT 1;\n\\unrestrict fromTheDump1\n", "a1b2c3");
    expect(r.code).toBe(0);
    expect(r.out).toBe("\\restrict a1b2c3\nSELECT 1;\n");
  });

  const refused: Array<[string, string, RegExp]> = [
    ["COPY FROM PROGRAM", "COPY t FROM PROGRAM 'id';\n", /COPY \.\.\. PROGRAM/],
    ["COPY TO PROGRAM split over lines, the semicolon on its own line", "COPY t FROM\nPROGRAM 'id'\n;\n", /COPY \.\.\. PROGRAM/],
    ["a comment between FROM and PROGRAM", "CoPy t FrOm /* x */ PrOgRaM 'id';\n", /COPY \.\.\. PROGRAM/],
    ["COPY (query) TO PROGRAM", "COPY (SELECT 1) TO PROGRAM 'id';\n", /COPY \.\.\. PROGRAM/],
    ["a function body that runs a program", "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN COPY t FROM PROGRAM 'id'; END $$;\n", /function body/],
    ["an escaped letter in an E'' body", "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS E'BEGIN COPY t FROM \\x50ROGRAM ''id''; END';\n", /function body/],
    ["a body continued on the next line", "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS 'BEGIN COPY t FROM '\n  'PROGRAM ''id''; END';\n", /function body/],
    ["a string a body runs", "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $b$ BEGIN EXECUTE 'COPY t FROM PROGRAM ''id'''; END $b$;\n", /function body/],
    ["a quoted dash before the COPY in a body", "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN x := '--'; COPY t FROM /* y */ PROGRAM 'id'; END $$;\n", /function body/],
    ["a psql shell command", "SELECT 1; \\! id\n", /client command/],
    ["a psql pipe", "SELECT 1 \\g |id\n", /client command/],
    ["a command after a COPY data block", "COPY a FROM stdin;\nx\n\\.\n\\! id\n", /client command/],
    ["a COPY line inside dollar quotes is not a data block", "SELECT $$\nCOPY a FROM stdin;\n$$; \\! id\n", /client command/],
    ["a COPY whose parenthesis keeps psql reading", "COPY a FROM stdin (;\n) ; \\! id\n", /client command/],
    ["an E'' string continued with an escaped quote", "SELECT E'a'\n'\\' x ' ; \\! id ; 'zz';\n", /client command/],
    ["a COPY inside BEGIN ATOMIC is not a data block", "CREATE FUNCTION f() BEGIN ATOMIC SELECT 1; COPY t FROM stdin;\n\\! id\nEND;\n", /client command/],
    ["a second statement on the COPY line", "COPY t FROM stdin; COPY u FROM PROGRAM 'id';\n1\n\\.\n", /COPY \.\.\. PROGRAM/],
    ["standard_conforming_strings off", "SET standard_conforming_strings = off;\n", /reads the text/],
    ["a client-only encoding", "SET client_encoding = 'SJIS';\n", /reads the text/],
    ["U& quoting", "SELECT U&'\\0050';\n", /U&/],
    ["a quote right after a number", "SELECT 1'x';\n", /number/],
    ["a dump cut inside table data", "COPY a FROM stdin;\n1\n", /data of a table/],
    ["a dump cut inside quoted text", "SELECT 'unterminated\n", /quoted text/],
    ["a dump cut in a statement", "CREATE TABLE x (a int)\n", /middle of a statement/],
  ];
  it.each(refused)("refuses %s: exit 73, the flag set, the line never passed on", (_name, sql, why) => {
    const r = scan(sql);
    expect(r.code).toBe(DUMP_REFUSED_EXIT);
    expect(r.flagged).toBe(true);
    expect(r.err).toMatch(/^tugra: the dump was not restored: /);
    expect(r.err).toMatch(why);
    // nothing that could run reached the output
    expect(r.out).not.toMatch(/PROGRAM 'id'|\\!|\\g/i);
  });

  it("a whole comment around PROGRAM hides nothing PostgreSQL would run (it reads nested comments the same way)", () => {
    const r = scan("SELECT '/*'; COPY t FROM /* '/*' */ PROGRAM 'id'; -- */\n");
    // PostgreSQL sees `COPY t FROM` and a comment: no program runs; the scan still refuses the unfinished statement
    expect(r.code).toBe(DUMP_REFUSED_EXIT);
    expect(r.err).toMatch(/middle of a statement/);
  });
});

describe("the restore pipeline exits 73 when the scan refused, even though psql ended well", () => {
  it("runs the generated lines under bash", () => {
    const dir = mkdtempSync(join(tmpdir(), "tugra-scanpipe-"));
    try {
      const sqlFile = join(dir, "d.sql");
      writeFileSync(sqlFile, "SELECT 1;\nCOPY t FROM PROGRAM 'id';\n");
      const got = join(dir, "got");
      const shq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
      const script = ["set -e", "set -o pipefail", ...scannedPgRestoreLines(`cat ${shq(sqlFile)}`, "c", `cat > ${shq(got)}`, false, shq), "echo DONE"].join("\n");
      const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
      expect(r.status).toBe(DUMP_REFUSED_EXIT);
      expect(r.stdout).not.toContain("DONE");
      expect(readFileSync(got, "utf8")).toBe("SELECT 1;\n");
      const ok = join(dir, "ok.sql");
      writeFileSync(ok, "SELECT 1;\n");
      const clean = ["set -e", "set -o pipefail", ...scannedPgRestoreLines(`cat ${shq(ok)}`, "c", `cat > ${shq(got)}`, false, shq), "echo DONE"].join("\n");
      const r2 = spawnSync("bash", ["-c", clean], { encoding: "utf8" });
      expect(r2.status).toBe(0);
      expect(r2.stdout).toContain("DONE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
