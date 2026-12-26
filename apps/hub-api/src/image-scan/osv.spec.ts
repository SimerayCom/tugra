import { deflateRawSync, crc32 } from "node:zlib";
import { advisoriesOf, countFindings, ecosystemOf, matchPackages, zipEntries, type Advisory, type ZipSource } from "./osv";
import type { OsPackage } from "./packages";

/** A small zip as the feeds write them: deflated entries and a central directory. */
function zip(files: Array<[string, string]>, damage?: (b: Buffer) => void, zip64Count?: number): Buffer {
  const parts: Buffer[] = [];
  const dir: Buffer[] = [];
  let at = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text);
    const packed = deflateRawSync(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(8, 8);
    head.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc32(data), 16);
    c.writeUInt32LE(packed.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(at, 42);
    parts.push(head, Buffer.from(name), packed);
    dir.push(c, Buffer.from(name));
    at += 30 + name.length + packed.length;
  }
  const d = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Math.min(files.length, 0xffff), 10);
  end.writeUInt32LE(d.length, 12);
  end.writeUInt32LE(at, 16);
  const extra: Buffer[] = [];
  if (zip64Count !== undefined) {
    // more than 65,535 entries: the count is in a zip64 end record, found through its locator
    const rec = Buffer.alloc(56);
    rec.writeUInt32LE(0x06064b50, 0);
    rec.writeBigUInt64LE(BigInt(zip64Count), 32);
    rec.writeBigUInt64LE(BigInt(d.length), 40);
    rec.writeBigUInt64LE(BigInt(at), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(at + d.length), 8);
    extra.push(rec, loc);
    end.writeUInt16LE(0xffff, 10);
  }
  const out = Buffer.concat([...parts, d, ...extra, end]);
  damage?.(out);
  return out;
}
const source = (b: Buffer): ZipSource => ({ size: b.length, read: async (o, n) => b.subarray(o, o + n) });
async function all(b: Buffer): Promise<string[]> {
  const out: string[] = [];
  for await (const e of zipEntries(source(b))) out.push(`${e.name}=${e.data.toString()}`);
  return out;
}

describe("zipEntries", () => {
  it("reads every file in the directory's order", async () => {
    expect(await all(zip([["a.json", '{"a":1}'], ["b.json", "x".repeat(5000)]]))).toEqual(['a.json={"a":1}', `b.json=${"x".repeat(5000)}`]);
  });

  it("takes the number of entries from the zip64 record of a file with more than 65,535", async () => {
    const files = Array.from({ length: 65_540 }, (_, i): [string, string] => [`${i}.json`, "1"]);
    let n = 0;
    for await (const _ of zipEntries(source(zip(files, undefined, files.length)))) n++;
    expect(n).toBe(65_540);
    await expect(all(zip([["a.json", "1"]], undefined, 2))).rejects.toThrow("damaged zip directory");
  });

  it("fails on a file that is cut short, is no zip, or whose directory is incomplete, instead of returning fewer advisories", async () => {
    const good = zip([["a.json", "1"], ["b.json", "2"]]);
    await expect(all(good.subarray(0, good.length - 30))).rejects.toThrow();
    await expect(all(Buffer.from("<html>not found</html>"))).rejects.toThrow("not a zip file");
    await expect(all(zip([["a.json", "1"]], (b) => b.writeUInt16LE(2, b.length - 12)))).rejects.toThrow("damaged zip directory");
  });
});

const rec = (over: object = {}) => ({
  id: "DEBIAN-CVE-2025-1000",
  upstream: ["CVE-2025-1000"],
  severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" }],
  affected: [
    { package: { name: "openssl", ecosystem: "Debian:12" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "3.0.15-1~deb12u1" }] }] },
    { package: { name: "openssl", ecosystem: "Debian:13" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }] }] },
  ],
  ...over,
});

describe("advisoriesOf", () => {
  it("keeps only the wanted releases, under the CVE's own name, with its score", () => {
    expect(advisoriesOf(rec(), new Set(["Debian:12"]))).toEqual([
      ["Debian:12", "openssl", { id: "CVE-2025-1000", severity: "critical", score: 9.8, estimated: false, ranges: [["0", "3.0.15-1~deb12u1"]] }],
    ]);
  });

  it("leaves out Debian's announcements, which repeat the CVE records without a severity", () => {
    const wanted = new Set(["Debian:12"]);
    for (const id of ["DSA-5764-1", "DLA-3942-2", "DTSA-1-1"]) expect(advisoriesOf(rec({ id, severity: undefined, upstream: ["CVE-2025-1000", "DEBIAN-CVE-2025-1000"] }), wanted)).toEqual([]);
  });

  it("drops a withdrawn record and one Debian calls unimportant; reads no garbage", () => {
    const wanted = new Set(["Debian:12"]);
    expect(advisoriesOf(rec({ withdrawn: "2026-01-01T00:00:00Z" }), wanted)).toEqual([]);
    const a = rec().affected[0]!;
    expect(advisoriesOf(rec({ affected: [{ ...a, ecosystem_specific: { urgency: "unimportant" } }] }), wanted)).toEqual([]);
    expect(advisoriesOf(rec({ affected: [{ ...a, package: { name: "x; rm", ecosystem: "Debian:12" } }] }), wanted)).toEqual([]);
    for (const junk of [null, 1, "x", {}, { id: 1 }]) expect(advisoriesOf(junk, wanted)).toEqual([]);
  });
});

describe("matchPackages", () => {
  const adv = (id: string, severity: Advisory["severity"], ranges: Advisory["ranges"]): Advisory => ({ id, severity, score: null, estimated: false, ranges });
  const pkg = (name: string, version: string, source = name, sourceVersion = version): OsPackage => ({ name, version, source, sourceVersion });

  it("compares the source package's version, once per advisory however many binaries it builds", () => {
    const db = new Map([["openssl", [adv("CVE-1", "high", [["0", "3.0.15-1"]])]]]);
    const hits = matchPackages("dpkg", [pkg("libssl3", "3.0.14-1", "openssl"), pkg("openssl", "3.0.14-1")], db);
    expect(hits).toEqual([{ id: "CVE-1", severity: "high", score: null, estimated: false, pkg: "openssl", version: "3.0.14-1", fixed: "3.0.15-1" }]);
    expect(matchPackages("dpkg", [pkg("libssl3", "3.0.15-1", "openssl")], db)).toEqual([]);
  });

  it("respects where a range starts, and ignores a package that was never affected", () => {
    const db = new Map([["xz", [adv("CVE-2", "critical", [["5.6.0-r0", "5.6.1-r2"]]), adv("CVE-3", "high", [["0", "0"]])]]]);
    expect(matchPackages("apk", [pkg("xz", "5.4.5-r0")], db)).toEqual([]);
    expect(matchPackages("apk", [pkg("xz", "5.6.0-r1")], db).map((f) => f.id)).toEqual(["CVE-2"]);
  });

  it("counts a version it cannot compare as affected rather than safe", () => {
    const db = new Map([["tool", [adv("CVE-4", "low", [["0", "1.0-r0"]])]]]);
    expect(matchPackages("apk", [pkg("tool", "nightly")], db)).toHaveLength(1);
  });

  it("puts the worst first and what can be fixed before what cannot", () => {
    const db = new Map([["a", [adv("CVE-5", "low", [["0", "9-1"]]), adv("CVE-6", "critical", [["0", null]]), adv("CVE-7", "critical", [["0", "9-1"]])]]]);
    const hits = matchPackages("dpkg", [pkg("a", "1-1")], db);
    expect(hits.map((f) => f.id)).toEqual(["CVE-7", "CVE-6", "CVE-5"]);
    expect(countFindings(hits)).toEqual({ critical: 2, high: 0, medium: 0, low: 1, unknown: 0, fixable: 2 });
  });
});

describe("ecosystemOf", () => {
  it("names the release of Debian and Alpine, and nothing for a distribution no feed covers", () => {
    expect(ecosystemOf({ kind: "dpkg", distro: "debian", release: "12" })).toEqual({ feed: "Debian", ecosystem: "Debian:12" });
    expect(ecosystemOf({ kind: "apk", distro: "alpine", release: "3.20.3" })).toEqual({ feed: "Alpine", ecosystem: "Alpine:v3.20" });
    expect(ecosystemOf({ kind: "dpkg", distro: "ubuntu", release: "24.04" })).toBeNull();
    expect(ecosystemOf({ kind: "apk", distro: "wolfi", release: "20230201" })).toBeNull();
    expect(ecosystemOf({ kind: "dpkg", distro: "debian", release: "" })).toBeNull();
  });
});

describe("library advisories", () => {
  const V3 = [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" }];
  const lib = (over: Record<string, unknown>, affected: Record<string, unknown>) => ({ id: "GHSA-aaaa-bbbb-cccc", aliases: ["CVE-2025-2000"], affected: [affected], ...over });
  const npm = (events: unknown[]) => ({ package: { name: "@scope/a", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events }] });
  const wanted = new Set(["npm", "PyPI"]);
  const as = (name: string, version: string): OsPackage => ({ name, version, source: name, sourceVersion: version });

  it("reads npm's ranges, also one that ends with the last affected version, under the CVE's name", () => {
    const [[eco, name, a]] = advisoriesOf(lib({ severity: V3 }, npm([{ introduced: "1.0.0" }, { last_affected: "1.4.0" }])), wanted) as [[string, string, Advisory]];
    expect([eco, name, a.id, a.severity]).toEqual(["npm", "@scope/a", "CVE-2025-2000", "critical"]);
    const open = (v: string) => matchPackages("npm", [as("@scope/a", v)], new Map([["@scope/a", [a]]])).length;
    expect([open("0.9.0"), open("1.0.0"), open("1.4.0"), open("1.4.1")]).toEqual([0, 1, 1, 0]);
  });

  it("takes GitHub's own level for a record without a vector, and calls a harmful package critical, only in the versions named", () => {
    expect(advisoriesOf(lib({ database_specific: { severity: "MODERATE" } }, npm([{ introduced: "0" }])), wanted)[0]![2].severity).toBe("medium");
    const mal = advisoriesOf(lib({ id: "MAL-2025-1" }, { package: { name: "debug", ecosystem: "npm" }, versions: ["4.4.2"] }), wanted)[0]![2];
    expect(mal).toMatchObject({ id: "MAL-2025-1", severity: "critical" });
    const db = new Map([["debug", [mal]]]);
    expect(matchPackages("npm", [as("debug", "4.4.2"), as("debug", "4.4.3")], db).map((f) => f.version)).toEqual(["4.4.2"]);
  });

  it("lists a flaw that two databases describe once, with the rating of the one that has it", () => {
    const py = (id: string, severity?: unknown) => lib({ id, severity }, { package: { name: "Foo_Bar", ecosystem: "PyPI" }, ranges: [{ type: "GIT", events: [{ introduced: "0" }] }, { type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "2.0" }] }] });
    const rows = [...advisoriesOf(py("PYSEC-2025-1"), wanted), ...advisoriesOf(py("GHSA-aaaa-bbbb-cccc", V3), wanted)];
    expect(rows.map((r) => r[1])).toEqual(["foo-bar", "foo-bar"]);
    const hits = matchPackages("pypi", [as("foo-bar", "1.9")], new Map([["foo-bar", rows.map((r) => r[2])]]));
    expect(hits).toMatchObject([{ id: "CVE-2025-2000", severity: "critical", fixed: "2.0" }]);
  });

  it("keeps every version of a library that is in the image", () => {
    const a = advisoriesOf(lib({}, npm([{ introduced: "0" }, { fixed: "3.0.0" }])), wanted)[0]![2];
    expect(matchPackages("npm", [as("@scope/a", "1.0.0"), as("@scope/a", "2.0.0")], new Map([["@scope/a", [a]]]))).toHaveLength(2);
  });
});
