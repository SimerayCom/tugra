import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbSpec } from "../databases/database-script";
import { checkClusterConsistency, readClusterExtensions, type RunDeps } from "./db-consistency-run";
import { controlReaderScript, createExtensionsLines, judgeExtensions, parseTargetImage, wantedExtensions } from "./pg-extensions-script";
import { describePg } from "./testing/pg-lab";

const spec = (id: string): DbSpec => ({ id, engine: "POSTGRES", image: "postgres:16-alpine", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });
const side = (c: string) => ({ serverId: `s-${c}`, spec: spec(c) });

describePg("extensions across a copy, against a real Postgres", (lab) => {
  const deps = (): RunDeps => ({ agentWs: { sendCommand: async (_s: string, cmd: string) => { const r = lab().bash(cmd); return { exitCode: r.status ?? 1, output: r.stdout }; } } });
  const read = (c: string) => readClusterExtensions(deps(), side(c.replace("tugra_db_", "")));

  beforeAll(() => {
    lab().start("tugra_db_src");
    // citext in its own schema at the default version; pg_trgm 1.3 is OLDER than the 1.6 the image installs by default
    lab().sql("tugra_db_src", "app", "create schema ext; create extension citext with schema ext; create extension pg_trgm version '1.3'; create table t(id int, name ext.citext); insert into t values (1, 'Ada')");
  }, 90_000);

  it("reads every database's extensions with their exact version and schema (as hex, so any name survives)", async () => {
    const byDb = await read("tugra_db_src");
    const app = byDb.get("app")!.filter((e) => e.name !== "plpgsql");
    expect(app).toEqual([
      { name: "citext", version: expect.any(String), schema: "ext" },
      { name: "pg_trgm", version: "1.3", schema: "public" },
    ]);
    expect(byDb.get("postgres")!.map((e) => e.name)).toEqual(["plpgsql"]);
  });

  it("a restore creates an extension at the image's DEFAULT version: pg_trgm 1.3 comes back as 1.6, and the comparison catches it", async () => {
    lab().start("tugra_db_up");
    lab().copyDatabase("tugra_db_src", "tugra_db_up", "app");
    expect(lab().sql("tugra_db_up", "app", "select extversion from pg_extension where extname = 'pg_trgm'")).toBe("1.6\n");
    const res = await checkClusterConsistency(deps(), side("src"), side("up"));
    expect(res.find((r) => r.database === "app")).toMatchObject({ state: "schema_differs", tables: [{ table: "pg_trgm", kind: "extension", source: "1.3@public", copy: "1.6@public" }] });
  }, 60_000);

  it("so the copy is refused BEFORE its data comes when the image would change an extension's version (exit 9 and the name)", async () => {
    lab().start("tugra_db_new");
    const wanted = wantedExtensions(await read("tugra_db_src"));
    const r = lab().bash(createExtensionsLines(spec("new"), wanted, wanted).join("\n"));
    expect(r.status).toBe(9);
    expect(r.stdout).toContain("TUGRA_EXT_VERSION pg_trgm");
  });

  it("when every installed version is the image's default, the main database gets them in their schemas first, and a restore over them keeps version and schema", async () => {
    lab().start("tugra_db_ok", "app");
    lab().start("tugra_db_good");
    lab().sql("tugra_db_good", "app", "create schema ext; create extension citext with schema ext; create extension pg_trgm; create table t(id int, name ext.citext); insert into t values (1, 'Ada'); create index t_trgm on t using gin ((name::text) gin_trgm_ops)");
    const wanted = wantedExtensions(await read("tugra_db_good"));
    const r = lab().bash(createExtensionsLines(spec("ok"), wanted, wanted).join("\n"));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("TUGRA_EXT_READY 2");
    // the extensions exist BEFORE the data
    expect(lab().sql("tugra_db_ok", "app", "select extname || '@' || n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where extname <> 'plpgsql' order by 1").trim().split("\n")).toEqual(["citext@ext", "pg_trgm@public"]);
    lab().copyDatabase("tugra_db_good", "tugra_db_ok", "app");
    const res = await checkClusterConsistency(deps(), side("good"), side("ok"));
    expect(res.find((x) => x.database === "app")!.state).toBe("ok"); // versions, schemas, the gin index over pg_trgm and the data are all there
  }, 90_000);

  describe("an extension that needs another one (pgrouting needs postgis: the name that sorts first is not the one that has to come first)", () => {
    /** A psql that refuses to create `citext` unless `pg_trgm` exists (the rule a real prerequisite makes), or never lets `pg_trgm` be created. */
    const shimDir = (rule: "needs" | "never"): string => {
      const dir = mkdtempSync(join(tmpdir(), "shim-"));
      const real = require("node:child_process").spawnSync("bash", ["-c", "command -v psql"], { encoding: "utf8", env: lab().env }).stdout.trim();
      const body =
        rule === "needs"
          ? `case "$*" in *'create extension if not exists "citext"'*) have=$(${real} -X -q -At -h "$PGHOST" -p "$PGPORT" -U tugra -d app -c "select count(*) from pg_extension where extname = 'pg_trgm'"); [ "$have" = 1 ] || { echo 'ERROR: required extension "pg_trgm" is not installed' >&2; exit 1; };; esac`
          : `case "$*" in *'create extension if not exists "pg_trgm"'*) echo 'ERROR: boom' >&2; exit 1;; esac`;
      writeFileSync(join(dir, "psql"), `#!/bin/bash\n${body}\nexec ${real} "$@"\n`);
      chmodSync(join(dir, "psql"), 0o755);
      return dir;
    };
    const wantedBoth = (c: string) => {
      const v = (n: string) => lab().sql(c, "app", `select default_version from pg_available_extensions where name = '${n}'`).trim();
      return [
        { name: "citext", version: v("citext"), schema: "public" },
        { name: "pg_trgm", version: v("pg_trgm"), schema: "public" },
      ];
    };

    it("is created after what it needs, in a later pass", () => {
      lab().start("tugra_db_ord");
      const dir = shimDir("needs");
      try {
        const w = wantedBoth("tugra_db_ord");
        const r = lab().bash(`export PATH='${dir}':$PATH\n${createExtensionsLines(spec("ord"), w, w).join("\n")}`);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("TUGRA_EXT_READY 2");
        expect(lab().sql("tugra_db_ord", "app", "select extname from pg_extension where extname in ('citext', 'pg_trgm') order by 1").trim().split("\n")).toEqual(["citext", "pg_trgm"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("one that can never be created ends it with exit 7 and its name, after a bounded number of passes", () => {
      lab().start("tugra_db_ord2");
      const dir = shimDir("never");
      try {
        const w = wantedBoth("tugra_db_ord2");
        const r = lab().bash(`export PATH='${dir}':$PATH\n${createExtensionsLines(spec("ord2"), w, w).join("\n")}`);
        expect(r.status).toBe(7);
        expect(r.stdout).toContain("TUGRA_EXT_FAILED pg_trgm");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("running it again changes nothing", async () => {
    const wanted = wantedExtensions(await read("tugra_db_good"));
    expect(lab().bash(createExtensionsLines(spec("ok"), wanted, wanted).join("\n")).status).toBe(0);
  });

  it("an extension the image does not ship stops with exit 6 and its name, before anything is created", () => {
    lab().start("tugra_db_none");
    const r = lab().bash(createExtensionsLines(spec("none"), [{ name: "no_such_extension", version: "1.0", schema: "public" }], []).join("\n"));
    expect(r.status).toBe(6);
    expect(r.stdout).toContain("TUGRA_EXT_MISSING no_such_extension");
  });

  it("a name that is not a plain identifier is refused, never put into a statement", () => {
    const r = lab().bash(createExtensionsLines(spec("none"), [{ name: 'x"; drop table t; --', version: "1.0", schema: "public" }], []).join("\n"));
    expect(r.status).toBe(8);
  });

  it("never prints the password", () => {
    const r = lab().bash(createExtensionsLines(spec("none"), [{ name: "no_such_extension", version: "1.0", schema: "public" }], []).join("\n"));
    expect(r.stdout).not.toContain("pw-never-printed");
  });
});

describe("what an image ships, read from its control files", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ctl-"));
    writeFileSync(join(dir, "vector.control"), "# vector\ncomment = 'x'\ndefault_version = '0.8.0'\nmodule_pathname = '$libdir/vector'\nrelocatable = true\n");
    writeFileSync(join(dir, "postgis.control"), "default_version = '3.4.2'  # pinned\nrelocatable = false\nschema = 'public'\n");
    writeFileSync(join(dir, "plpgsql.control"), "default_version = '1.0'\nschema = pg_catalog\n");
    writeFileSync(join(dir, "nodefault.control"), "comment = 'x'\n");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const shipped = () => {
    const r = require("node:child_process").spawnSync("bash", ["-c", controlReaderScript([`${dir}/*.control`])], { encoding: "utf8" });
    return parseTargetImage(r.stdout).shipped;
  };

  it("lists the default version and the fixed schema of each, quoted or not, with a trailing comment or not", () => {
    const s = shipped();
    expect(s.get("vector")).toEqual({ defaultVersion: "0.8.0", fixedSchema: null });
    expect(s.get("postgis")).toEqual({ defaultVersion: "3.4.2", fixedSchema: "public" });
    expect(s.get("plpgsql")).toEqual({ defaultVersion: "1.0", fixedSchema: "pg_catalog" });
    expect(s.get("nodefault")).toEqual({ defaultVersion: null, fixedSchema: null });
  });

  it("judges name, version and schema against it", () => {
    const s = shipped();
    expect(judgeExtensions([{ name: "vector", version: "0.8.0", schema: "public" }], s)).toEqual({ ok: true, missing: [], differs: [] });
    expect(judgeExtensions([{ name: "vector", version: "0.7.0", schema: "public" }], s)).toEqual({ ok: false, missing: [], differs: ["vector 0.7.0>0.8.0"] });
    expect(judgeExtensions([{ name: "postgis", version: "3.4.2", schema: "extensions" }], s)).toEqual({ ok: false, missing: [], differs: ["postgis in extensions>public"] });
    expect(judgeExtensions([{ name: "pgcrypto", version: "1.3", schema: "public" }], s)).toEqual({ ok: false, missing: ["pgcrypto"], differs: [] });
    expect(judgeExtensions([{ name: "nodefault", version: "1.0", schema: "public" }], s).differs).toEqual(["nodefault 1.0>?"]);
  });
});
