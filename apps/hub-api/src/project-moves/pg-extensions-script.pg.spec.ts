import type { DbSpec } from "../databases/database-script";
import { createExtensionsLines, judgeExtensions, parseSourceExtensions, sourceExtensionLines, wantedNames } from "./pg-extensions-script";
import { describePg } from "./testing/pg-lab";

const spec = (id: string): DbSpec => ({ id, engine: "POSTGRES", image: "postgres:16-alpine", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });

describePg("extensions across a copy, against a real Postgres", (lab) => {
  beforeAll(() => {
    lab().start("tugra_db_src");
    lab().sql("tugra_db_src", "app", "create extension pg_trgm; create schema ext; create extension citext with schema ext; create table t(id int, name ext.citext); create index t_trgm on t using gin (name public.gin_trgm_ops) ; insert into t values (1, 'Ada')");
    lab().start("tugra_db_copy");
  }, 90_000);

  it("reads the extensions of every database of the source with their schema; plpgsql is left out", () => {
    const r = lab().bash(sourceExtensionLines(spec("src")).join("\n"));
    expect(r.status).toBe(0);
    const src = parseSourceExtensions(r.stdout);
    expect(src.byDb.app).toEqual([
      { name: "citext", version: expect.any(String), schema: "ext" },
      { name: "pg_trgm", version: expect.any(String), schema: "public" },
    ]);
    expect(src.byDb.postgres).toBeUndefined();
    expect(wantedNames(src)).toEqual(["citext", "pg_trgm"]);
  });

  it("creates them on the copy, each in the schema the source had, BEFORE the data; the restore that follows then goes through", () => {
    const src = parseSourceExtensions(lab().bash(sourceExtensionLines(spec("src")).join("\n")).stdout);
    const r = lab().bash(createExtensionsLines(spec("copy"), src.byDb.app).join("\n"));
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("TUGRA_EXT_READY 2");
    expect(lab().sql("tugra_db_copy", "app", "select extname || '@' || n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where extname <> 'plpgsql' order by 1").trim().split("\n")).toEqual(["citext@ext", "pg_trgm@public"]);
    // the data comes into a database that already has them: pg_restore --clean --single-transaction handles it
    lab().copyDatabase("tugra_db_src", "tugra_db_copy", "app");
    expect(lab().sql("tugra_db_copy", "app", "select name::text from t")).toBe("Ada\n");
  }, 60_000);

  it("running it again changes nothing (create if not exists)", () => {
    const r = lab().bash(createExtensionsLines(spec("copy"), [{ name: "pg_trgm", version: "1", schema: "public" }]).join("\n"));
    expect(r.status).toBe(0);
  });

  it("an extension the image does not ship stops with exit 6 and its name, before anything is created", () => {
    const r = lab().bash(createExtensionsLines(spec("copy"), [{ name: "pg_trgm", version: "1", schema: "public" }, { name: "no_such_extension", version: "1", schema: "public" }]).join("\n"));
    expect(r.status).toBe(6);
    expect(r.stderr).toContain("TUGRA_EXT_MISSING no_such_extension");
  });

  it("a name that is not a plain identifier is refused, never put into a statement", () => {
    const r = lab().bash(createExtensionsLines(spec("copy"), [{ name: 'x"; drop table t; --', version: "1", schema: "public" }]).join("\n"));
    expect(r.status).toBe(8);
    expect(lab().sql("tugra_db_copy", "app", "select count(*) from t")).toBe("1\n");
  });

  it("never prints the password", () => {
    const r = lab().bash(createExtensionsLines(spec("copy"), [{ name: "pg_trgm", version: "1", schema: "public" }]).join("\n"));
    expect(r.stdout + r.stderr).not.toContain("pw-never-printed");
  });
});

describe("judgeExtensions", () => {
  const src = { imageId: "sha256:a", byDb: { app: [{ name: "vector", version: "0.7", schema: "public" }] } };
  it("the same image id is enough", () => expect(judgeExtensions(src, { imageId: "sha256:a", available: [] })).toEqual({ ok: true, missing: [], sameImage: true }));
  it("another image must ship each extension", () => {
    expect(judgeExtensions(src, { imageId: "sha256:b", available: ["vector"] })).toMatchObject({ ok: true, sameImage: false });
    expect(judgeExtensions(src, { imageId: "sha256:b", available: ["pg_trgm"] })).toMatchObject({ ok: false, missing: ["vector"] });
  });
  it("an unknown source image id never counts as the same", () => expect(judgeExtensions({ ...src, imageId: "" }, { imageId: "", available: [] }).ok).toBe(false));
  it("nothing to provide is ok", () => expect(judgeExtensions({ imageId: "", byDb: {} }, { imageId: "x", available: [] }).ok).toBe(true));
});
