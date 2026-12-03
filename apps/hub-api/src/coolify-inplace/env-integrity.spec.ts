import { envEntryHash, type AppRuntime } from "./app-runtime";
import { classifyEnv, hashDiffering } from "./env-integrity";

const salt = "0".repeat(32);
const h = (k: string, v: string): string => `${k}=h:${envEntryHash(salt, k, v)}`;
const rt = (env: Record<string, string>): AppRuntime => ({ spec: { v: 1, image: "i", env: Object.entries(env).map(([k, v]) => h(k, v)) }, aliases: [], imageId: "sha256:" + "a".repeat(64) }) as unknown as AppRuntime;
const OWN = {
  hosts: ["tugra_db_cmx080vl90scmmp019pecfhfe", "tugra_db_cmx0sec00000000000000000a"],
  uuids: ["hap14yfrktu3szwm6r5rugd6", "a12j8ae0gs7orcx8o8cil5yy", "k60kmns0inotexx30ssmknw0"],
  owners: { tugra_db_cmx080vl90scmmp019pecfhfe: ["hap14yfrktu3szwm6r5rugd6"], tugra_db_cmx0sec00000000000000000a: ["k60kmns0inotexx30ssmknw0"] },
};

const SECTION = { DATABASE_URL: "postgres://u:p@k60kmns0inotexx30ssmknw0:5432/section", REDIS_URL: "redis://:p@z8a9f34x7rzukvkqdckbn4y3:6379", JWT: "sec" };
const YENI = { DATABASE_URL: "postgres://u:p@hap14yfrktu3szwm6r5rugd6:5432/yeni", REDIS_URL: "redis://:p@ws26rmr5nqby960l8s7v0kd4:6379", JWT: "yeni" };

const run = (tugra: Record<string, string>, over: Partial<Parameters<typeof classifyEnv>[0]> = {}) => classifyEnv({ coolify: rt(YENI), tugra, salt, others: [rt(SECTION)], scope: OWN, exact: new Map(), ...over });

describe("classifyEnv", () => {
  it("a Tugra record equal to its own Coolify container differs in nothing", () => {
    expect(run({ ...YENI })).toEqual([]);
  });
  it("a value another project's resource owns is foreign, and so is a value equal to another app's value on the box", () => {
    expect(run({ ...YENI, DATABASE_URL: SECTION.DATABASE_URL, REDIS_URL: SECTION.REDIS_URL })).toEqual([
      { name: "DATABASE_URL", class: "foreign" },
      { name: "REDIS_URL", class: "foreign" },
    ]);
    // a value with no host to name, equal to another app's: foreign by equality
    expect(run({ ...YENI, JWT: "sec" })).toEqual([{ name: "JWT", class: "foreign" }]);
  });
  it("a variable the image bakes with the same value is the app's own, even when every app on the box holds it (HOST=0.0.0.0 built in)", () => {
    const own = { ...rt(YENI), baked: [h("HOST", "0.0.0.0"), h("PORT", "3001")] } as AppRuntime;
    const neighbour = rt({ ...SECTION, HOST: "0.0.0.0", PORT: "3001" });
    expect(run({ ...YENI, HOST: "0.0.0.0", PORT: "3001" }, { coolify: own, others: [neighbour] })).toEqual([]);
    // without the image baking it, the same value only the record holds is a neighbour's leftover
    expect(run({ ...YENI, HOST: "0.0.0.0" }, { others: [neighbour] })).toEqual([{ name: "HOST", class: "foreign" }]);
    // a value the image bakes differently is not excused
    expect(run({ ...YENI, PORT: "3001" }, { coolify: { ...rt(YENI), baked: [h("PORT", "3002")] } as AppRuntime, others: [neighbour] })).toEqual([{ name: "PORT", class: "foreign" }]);
  });
  it("a key remapped to its own Tugra resource is expected", () => {
    const own = "postgres://u:p@tugra_db_cmx080vl90scmmp019pecfhfe:5432/yeni";
    expect(run({ ...YENI, DATABASE_URL: own }, { exact: new Map([["DATABASE_URL", YENI.DATABASE_URL]]) })).toEqual([{ name: "DATABASE_URL", class: "expected" }]);
    // without Coolify's own value to compare with, a host is not taken as expected
    expect(run({ ...YENI, DATABASE_URL: own })).toEqual([{ name: "DATABASE_URL", class: "other" }]);
  });
  it("a host of this move's own that Coolify's value for this app does not name (a neighbour's database) is foreign, not expected", () => {
    const neighbour = "postgres://u:p@tugra_db_cmx0sec00000000000000000a:5432/yeni";
    expect(run({ ...YENI, DATABASE_URL: neighbour }, { exact: new Map([["DATABASE_URL", YENI.DATABASE_URL]]) })).toEqual([{ name: "DATABASE_URL", class: "foreign" }]);
  });
  it("an empty value is reported even when Coolify's own container holds it empty too; a differing one keeps its own class", () => {
    const blank = { ...YENI, WEB_AUTH_SHARED_SECRET: "", RC_API_KEY: "  " };
    expect(run(blank, { coolify: rt(blank) })).toEqual([
      { name: "RC_API_KEY", class: "empty" },
      { name: "WEB_AUTH_SHARED_SECRET", class: "empty" },
    ]);
    // emptied in Tugra while Coolify holds a value: the record differs for no known reason, listed once
    expect(run({ ...YENI, JWT: "" })).toEqual([{ name: "JWT", class: "other" }]);
  });
  it("a key the record lacks is carried-missing; a key that differs for no known reason is other", () => {
    const { REDIS_URL: _drop, ...rest } = YENI;
    void _drop;
    expect(run({ ...rest, JWT: "something-else" })).toEqual([
      { name: "JWT", class: "other" },
      { name: "REDIS_URL", class: "carried_missing" },
    ]);
  });
  it("a key only the record has is listed only when it equals another app's value; Coolify's own variables are not judged", () => {
    expect(run({ ...YENI, EXTRA_ONLY: "mine", SECTION_KEY: "x" }, { others: [rt({ ...SECTION, SECTION_KEY: "x" })] })).toEqual([{ name: "SECTION_KEY", class: "foreign" }]);
    const c = rt({ ...YENI, COOLIFY_FQDN: "a", HOSTNAME: "b" });
    expect(classifyEnv({ coolify: c, tugra: { ...YENI }, salt, others: [], scope: OWN, exact: new Map() })).toEqual([]);
  });
  it("a hash that only the quoting made differ is no difference once the exact values agree", () => {
    const tugra = { ...YENI, JWT: 'a"b' };
    expect(run(tugra)).toEqual([{ name: "JWT", class: "other" }]);
    expect(run(tugra, { exact: new Map([["JWT", 'a"b']]) })).toEqual([]);
  });
  it("hashDiffering lists the names to read exactly", () => {
    expect(hashDiffering(rt(YENI), { ...YENI, JWT: "x" }, salt)).toEqual(["JWT"]);
    expect(hashDiffering(rt(YENI), { ...YENI }, salt)).toEqual([]);
  });
});
