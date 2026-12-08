import type { DbSpec } from "../databases/database-script";
import { checkClusterConsistency, listClusterDatabases, type RunDeps } from "./db-consistency-run";
import { BIG_TABLE_BYTES } from "./pg-inspect-script";

const hex = (v: string): string => Buffer.from(v, "utf8").toString("hex");
const spec = (id: string): DbSpec => ({ id, engine: "POSTGRES", image: "postgres:16", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });
const side = (id: string) => ({ serverId: `srv-${id}`, spec: spec(id) });

interface Table { rel: string; bytes: number; rows: number; hash: string }

/**
 * A cluster that answers the inspection protocol from a description: its databases (one of them `app`), the tables of `app`, and what each
 * call was asked (the commands are kept, so a spec can see how the tables were hashed and in how many calls).
 */
function cluster(o: { dbs?: Array<{ name: string; allowConn?: boolean; template?: boolean }>; tables?: Table[] }) {
  const dbs = o.dbs ?? [{ name: "app" }, { name: "template0", allowConn: false, template: true }, { name: "template1", template: true }];
  const tables = o.tables ?? [];
  const checks: string[] = [];
  const answer = (cmd: string): string => {
    if (cmd.includes("TUGRA_DBTOTAL")) return `TUGRA_DBTOTAL ${dbs.length}\n${dbs.map((d) => `TUGRA_D ${hex(d.name)} ${d.allowConn === false ? 0 : 1} ${d.template ? 1 : 0}`).join("\n")}\nTUGRA_END ${dbs.length}\n`;
    if (cmd.includes("TUGRA_C ")) return `TUGRA_C ${"a".repeat(32)}\nTUGRA_END 1\n`;
    if (cmd.includes("TUGRA_TTOTAL")) {
      // a page of the listing: the protocol's own offset and limit
      const [offset, limit] = (/offset (\d+) limit (\d+)/.exec(cmd) ?? ["", "0", "100"]).slice(1).map(Number);
      const page = tables.slice(offset, offset + limit);
      return `TUGRA_TTOTAL ${tables.length}\n${page.map((t) => `TUGRA_T ${hex("public")} ${hex(t.rel)} r ${t.bytes} -`).join("\n")}\nTUGRA_END ${page.length}\n`;
    }
    if (cmd.includes("TUGRA_QTOTAL")) return `TUGRA_QTOTAL 0\nTUGRA_END 0\n`;
    // a check call: one TUGRA_R line per table asked for
    checks.push(cmd);
    const asked = [...cmd.matchAll(/'TUGRA_R ([0-9a-f]+) ([0-9a-f]+) '/g)];
    const lines = asked.map((m) => {
      const t = tables.find((x) => hex(x.rel) === m[2])!;
      return `TUGRA_R ${m[1]} ${m[2]} ${t.rows} full ${t.hash}`;
    });
    return `${lines.join("\n")}\nTUGRA_END ${lines.length}\n`;
  };
  return { checks, answer };
}

function agent(clusters: Record<string, ReturnType<typeof cluster>>): RunDeps {
  return { agentWs: { sendCommand: async (serverId: string, cmd: string) => ({ exitCode: 0, output: clusters[serverId.replace("srv-", "")].answer(cmd) }) } };
}

describe("the gate hashes every row of every table, whatever its size", () => {
  const big = (hash: string): Table => ({ rel: "events", bytes: 5 * BIG_TABLE_BYTES, rows: 900_000_000, hash });
  const small = (n: number): Table => ({ rel: `t${n}`, bytes: 1000, rows: 5, hash: `${n}` });

  it("a table of several GiB is asked for with a complete hash (no sample), on its own, on both clusters", async () => {
    const src = cluster({ tables: [small(1), big("111"), small(2)] });
    const cpy = cluster({ tables: [small(1), big("111"), small(2)] });
    const res = await checkClusterConsistency(agent({ src, cpy }), side("src"), side("cpy"));
    const app = res.find((r) => r.database === "app")!;
    expect(app).toMatchObject({ state: "ok", tablesFull: 3, tablesSampled: 0 });
    for (const c of [src, cpy]) {
      const all = c.checks.join("\n");
      expect(all).not.toMatch(/sampled|hashtextextended|limit 5000/);
      expect(all).toContain("' full '");
      // the big table is its own call: one long pass is never hidden among many small ones
      const withBig = c.checks.filter((cmd) => cmd.includes(`'TUGRA_R ${hex("public")} ${hex("events")} '`));
      expect(withBig).toHaveLength(1);
      expect((withBig[0].match(/'TUGRA_R /g) ?? []).length).toBe(1);
    }
  });

  it("a changed row in that big table fails the gate (a sample would have passed it)", async () => {
    const src = cluster({ tables: [big("111")] });
    const cpy = cluster({ tables: [big("222")] });
    const app = (await checkClusterConsistency(agent({ src, cpy }), side("src"), side("cpy"))).find((r) => r.database === "app")!;
    expect(app.state).toBe("data_differs");
    expect(app.tables).toEqual([{ table: "public.events", kind: "content", source: "900000000", copy: "900000000", sampled: false }]);
  });

  it("small tables share calls (at most a page each) and still all get a complete hash", async () => {
    const tables = Array.from({ length: 130 }, (_, i) => small(i));
    const src = cluster({ tables });
    const cpy = cluster({ tables });
    const app = (await checkClusterConsistency(agent({ src, cpy }), side("src"), side("cpy"))).find((r) => r.database === "app")!;
    expect(app).toMatchObject({ state: "ok", tablesFull: 130, tablesSampled: 0 });
    expect(src.checks).toHaveLength(2); // 100 + 30
  });
});

describe("a template database somebody made is never skipped", () => {
  const dbs = (extra: Array<{ name: string; allowConn?: boolean; template?: boolean }>) => [{ name: "app" }, { name: "template0", allowConn: false, template: true }, { name: "template1", template: true }, ...extra];

  it("the two the server makes are left out, and the gate passes", async () => {
    const res = await checkClusterConsistency(agent({ src: cluster({ dbs: dbs([]) }), cpy: cluster({ dbs: dbs([]) }) }), side("src"), side("cpy"));
    expect(res.map((r) => r.database)).toEqual(["app"]);
  });

  it("a user-made template database on the source ends the gate with its name, before any row is compared", async () => {
    const src = cluster({ dbs: dbs([{ name: "tpl_customers", template: true }]) });
    await expect(checkClusterConsistency(agent({ src, cpy: cluster({ dbs: dbs([]) }) }), side("src"), side("cpy"))).rejects.toMatchObject({
      code: "db_consistency_failed",
      detail: expect.stringContaining('"tpl_customers" is a template database'),
    });
    expect(src.checks).toHaveLength(0);
  });

  it("one on the copy ends it too", async () => {
    await expect(checkClusterConsistency(agent({ src: cluster({ dbs: dbs([]) }), cpy: cluster({ dbs: dbs([{ name: "tpl_x", template: true }]) }) }), side("src"), side("cpy"))).rejects.toMatchObject({ code: "db_consistency_failed" });
  });

  it("the preflight's list of databases keeps the user's templates and drops only the built-in ones", async () => {
    const list = await listClusterDatabases(agent({ src: cluster({ dbs: dbs([{ name: "tpl_customers", template: true }, { name: "sealed", allowConn: false }]) }) }), side("src"));
    expect(list.map((d) => [d.name, d.template, d.allowConn])).toEqual([["app", false, true], ["tpl_customers", true, true], ["sealed", false, false]]);
  });
});
