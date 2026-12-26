import { inflateRawSync } from "node:zlib";
import { rate, type Severity } from "./cvss";
import { isLibraryName, pypiName, type LibraryKind } from "./libraries";
import { compareApk, compareDpkg, comparePep440, compareSemver } from "./versions";
import type { OsPackage, PackageList } from "./packages";

/**
 * Advisories in OSV's format, from its public bulk files (one zip per ecosystem). The hub downloads the whole file and matches at
 * home: no package name, image or app of an install is ever sent anywhere.
 */
export type Feed = "Alpine" | "Debian" | "npm" | "PyPI";
export const FEEDS: readonly Feed[] = ["Alpine", "Debian", "npm", "PyPI"];
export const OS_FEEDS: readonly Feed[] = ["Alpine", "Debian"];
/** A language's advisories are one list: the feed is its own ecosystem. */
export const LIBRARY_FEED: Readonly<Record<LibraryKind, Feed>> = { npm: "npm", pypi: "PyPI" };
export const feedUrl = (feed: Feed): string => `https://osv-vulnerabilities.storage.googleapis.com/${feed}/all.zip`;

/** One advisory for one package of one distribution release or language, as the hub keeps it. */
export interface Advisory {
  id: string;
  severity: Severity;
  score: number | null;
  estimated: boolean;
  /** [first affected version, first fixed version or null, last affected version when that is what the record gives]. */
  ranges: Array<[string, string | null, string?]>;
}

export interface Finding extends Omit<Advisory, "ranges"> {
  pkg: string;
  version: string;
  /** The version that fixes it in this release; null while the distribution has none. */
  fixed: string | null;
}

/** The advisory key of an image's distribution release; null when no feed covers it (which is "not covered", never "clean"). */
export function ecosystemOf(list: Pick<PackageList, "distro" | "release" | "kind">): { feed: Feed; ecosystem: string } | null {
  if (list.kind === "dpkg" && list.distro === "debian") {
    const major = /^(\d{1,3})(?:\.\d+)?$/.exec(list.release)?.[1];
    return major ? { feed: "Debian", ecosystem: `Debian:${major}` } : null;
  }
  if (list.kind === "apk" && list.distro === "alpine") {
    const m = /^(\d{1,2}\.\d{1,3})(?:\.\d+)?$/.exec(list.release);
    return m ? { feed: "Alpine", ecosystem: `Alpine:v${m[1]}` } : null;
  }
  return null;
}

// ---- zip ----

const MAX_ENTRY = 8 * 1024 * 1024;

export interface ZipSource {
  size: number;
  read(offset: number, length: number): Promise<Buffer>;
}

/**
 * The files of a zip, one at a time, by its central directory. Entry names are never used as paths. Only what these feeds use is
 * understood (stored or deflated, no encryption, a zip64 end record because Debian's file has more than 65,535 entries); anything else is
 * an error, not a skipped advisory.
 */
export async function* zipEntries(src: ZipSource): AsyncGenerator<{ name: string; data: Buffer }> {
  const tail = await src.read(Math.max(0, src.size - 65_557), Math.min(src.size, 65_557));
  const at = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (at < 0 || at + 22 > tail.length) throw new Error("not a zip file");
  let count = tail.readUInt16LE(at + 10);
  let dirSize = tail.readUInt32LE(at + 12);
  let dirAt = tail.readUInt32LE(at + 16);
  // a full field means "see the zip64 end record", which a locator right before this record points to
  const full = count === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff;
  if (full && at >= 20 && tail.readUInt32LE(at - 20) === 0x07064b50) {
    const end = await src.read(Number(tail.readBigUInt64LE(at - 12)), 56);
    if (end.length < 56 || end.readUInt32LE(0) !== 0x06064b50) throw new Error("damaged zip directory");
    count = Number(end.readBigUInt64LE(32));
    dirSize = Number(end.readBigUInt64LE(40));
    dirAt = Number(end.readBigUInt64LE(48));
  }
  if (dirAt + dirSize > src.size || dirSize > 256 * 1024 * 1024) throw new Error("damaged zip directory");
  const dir = await src.read(dirAt, dirSize);
  let p = 0;
  let seen = 0;
  while (p + 46 <= dir.length && dir.readUInt32LE(p) === 0x02014b50) {
    const flags = dir.readUInt16LE(p + 8);
    const method = dir.readUInt16LE(p + 10);
    const packed = dir.readUInt32LE(p + 20);
    const size = dir.readUInt32LE(p + 24);
    const nameLen = dir.readUInt16LE(p + 28);
    const next = p + 46 + nameLen + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
    const local = dir.readUInt32LE(p + 42);
    const name = dir.toString("utf8", p + 46, p + 46 + nameLen);
    p = next;
    seen++;
    if (name.endsWith("/")) continue;
    if (flags & 1) throw new Error("encrypted zip entry");
    if (method !== 0 && method !== 8) throw new Error(`zip method ${method} is not supported`);
    if (size > MAX_ENTRY || packed > MAX_ENTRY) throw new Error("zip entry too large");
    const head = await src.read(local, 30);
    if (head.length < 30 || head.readUInt32LE(0) !== 0x04034b50) throw new Error("damaged zip entry");
    const raw = await src.read(local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), packed);
    if (raw.length !== packed) throw new Error("zip file is cut short");
    const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: MAX_ENTRY });
    if (data.length !== size) throw new Error("damaged zip entry");
    yield { name, data };
  }
  if (p !== dir.length || seen !== count) throw new Error("damaged zip directory");
}

// ---- records ----

const PKG_NAME = /^[A-Za-z0-9][A-Za-z0-9+._-]{0,199}$/;
const ADVISORY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/** Debian files every issue twice: per CVE (DEBIAN-CVE-…, with the severity) and per announcement, which would list the same flaw again, unrated. */
const DEBIAN_ANNOUNCEMENT = /^(?:DSA|DLA|DTSA)-/;
const CVE = /^CVE-\d{4}-\d{4,}$/;
const GHSA = /^GHSA(?:-[a-z0-9]{4}){3}$/;
/** A package (version) that was published to do harm. */
export const isMalware = (id: string): boolean => id.startsWith("MAL-");
/** GitHub's own words for the level, for a record without a CVSS vector. */
const REVIEWED: Readonly<Record<string, Severity>> = { CRITICAL: "critical", HIGH: "high", MODERATE: "medium", LOW: "low" };
/** A record that lists affected versions one by one instead of a range names a handful. */
const MAX_LISTED = 1_000;

/** The one name of a flaw that two databases describe (GitHub's and Python's own): its CVE, else GitHub's id. */
function libraryId(id: string, aliases: unknown): string {
  if (isMalware(id)) return id;
  const names = (Array.isArray(aliases) ? aliases : []).filter((a): a is string => typeof a === "string");
  const cves = names.filter((a) => CVE.test(a));
  if (cves.length === 1) return cves[0]!;
  const ghsa = names.filter((a) => GHSA.test(a));
  return id.startsWith("PYSEC-") && ghsa.length === 1 ? ghsa[0]! : id;
}

/** The parts of one OSV record that apply to the wanted releases: [ecosystem, package, advisory]. */
export function advisoriesOf(record: unknown, wanted: ReadonlySet<string>): Array<[string, string, Advisory]> {
  const r = record as { id?: unknown; upstream?: unknown; aliases?: unknown; withdrawn?: unknown; severity?: unknown; database_specific?: { severity?: unknown }; affected?: unknown };
  if (!r || typeof r.id !== "string" || r.withdrawn || DEBIAN_ANNOUNCEMENT.test(r.id) || !Array.isArray(r.affected)) return [];
  const cve = Array.isArray(r.upstream) && r.upstream.length === 1 ? r.upstream[0] : null;
  const osId = typeof cve === "string" && CVE.test(cve) ? cve : r.id;
  if (!ADVISORY_ID.test(osId)) return [];
  const out: Array<[string, string, Advisory]> = [];
  for (const a of r.affected as Array<{ package?: { name?: unknown; ecosystem?: unknown }; ranges?: unknown; versions?: unknown; severity?: unknown; ecosystem_specific?: { urgency?: unknown } }>) {
    const eco = a?.package?.ecosystem;
    const given = a?.package?.name;
    if (typeof eco !== "string" || !wanted.has(eco) || typeof given !== "string") continue;
    const kind: LibraryKind | null = eco === "npm" ? "npm" : eco === "PyPI" ? "pypi" : null;
    if (!(kind ? isLibraryName(kind, given) : PKG_NAME.test(given))) continue;
    const name = kind === "pypi" ? pypiName(given) : given;
    // Debian's own judgement that the issue does not matter in its package (a disputed report, not built, documentation only)
    if (a.ecosystem_specific?.urgency === "unimportant") continue;
    const ranges: Advisory["ranges"] = [];
    for (const g of (Array.isArray(a.ranges) ? a.ranges : []) as Array<{ type?: unknown; events?: unknown }>) {
      if ((g?.type !== "ECOSYSTEM" && !(kind && g?.type === "SEMVER")) || !Array.isArray(g.events)) continue;
      let from: string | null = null;
      for (const e of g.events as Array<{ introduced?: unknown; fixed?: unknown; last_affected?: unknown }>) {
        if (typeof e?.introduced === "string") {
          if (from !== null) ranges.push([from, null]);
          from = e.introduced;
        } else if (typeof e?.fixed === "string" && from !== null) {
          // several fixes after one start: the first closes the range
          ranges.push([from, e.fixed]);
          from = null;
        } else if (typeof e?.last_affected === "string" && from !== null) {
          ranges.push([from, null, e.last_affected]);
          from = null;
        }
      }
      if (from !== null) ranges.push([from, null]);
    }
    if (kind && !ranges.length) for (const v of (Array.isArray(a.versions) ? a.versions : []).slice(0, MAX_LISTED)) if (typeof v === "string") ranges.push([v, null, v]);
    if (!ranges.length) continue;
    const rated = rate(Array.isArray(a.severity) && a.severity.length ? a.severity : r.severity);
    if (kind && isMalware(r.id)) Object.assign(rated, { severity: "critical", score: null, estimated: false });
    else if (kind && rated.severity === "unknown") rated.severity = REVIEWED[String(r.database_specific?.severity)] ?? "unknown";
    out.push([eco, name, { id: kind ? libraryId(r.id, r.aliases) : osId, ...rated, ranges }]);
  }
  return out;
}

// ---- matching ----

const RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, unknown: 4 };

export type PackageKind = "dpkg" | "apk" | LibraryKind;

/** -1/0/1 in the order of that kind of package, or null when a version cannot be ordered. */
export const comparatorOf = (kind: PackageKind): ((a: string, b: string) => number | null) => ({ dpkg: compareDpkg, apk: compareApk, npm: compareSemver, pypi: comparePep440 })[kind];

/**
 * The open advisories of an image's packages, worst first and fixable before not. One line per advisory and source package; an image may
 * hold a library in several versions, so there also one per version.
 */
export function matchPackages(kind: PackageKind, packages: readonly OsPackage[], advisories: ReadonlyMap<string, readonly Advisory[]>): Finding[] {
  const cmp = comparatorOf(kind);
  const library = kind === "npm" || kind === "pypi";
  const found = new Map<string, Finding>();
  for (const p of packages) {
    for (const a of advisories.get(p.source) ?? []) {
      const key = library ? `${a.id} ${p.source} ${p.sourceVersion}` : `${a.id} ${p.source}`;
      const seen = found.get(key);
      // the same flaw from two databases, one of which does not rate it
      if (seen && !(seen.severity === "unknown" && a.severity !== "unknown")) continue;
      for (const [from, fixed, last] of a.ranges) {
        const started = from === "0" || (cmp(p.sourceVersion, from) ?? 0) >= 0;
        // a version that cannot be compared counts as affected: silence would read as safe
        const open = last !== undefined ? (cmp(p.sourceVersion, last) ?? 0) <= 0 : fixed === null || (cmp(p.sourceVersion, fixed) ?? -1) < 0;
        // apk's "0" fix means the package was never affected
        if (!started || !open || fixed === "0") continue;
        found.set(key, { id: a.id, severity: a.severity, score: a.score, estimated: a.estimated, pkg: p.source, version: p.sourceVersion, fixed });
        break;
      }
    }
  }
  return sortFindings([...found.values()]);
}

/** Worst first, what can be fixed before what cannot. Sorts in place. */
export function sortFindings<T extends Finding>(findings: T[]): T[] {
  return findings.sort(
    (x, y) => RANK[x.severity] - RANK[y.severity] || Number(x.fixed === null) - Number(y.fixed === null) || (y.score ?? 0) - (x.score ?? 0) || x.pkg.localeCompare(y.pkg) || x.id.localeCompare(y.id),
  );
}

export interface SeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
  fixable: number;
}

export function countFindings(findings: readonly Finding[]): SeverityCounts {
  const c: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0 };
  for (const f of findings) {
    c[f.severity]++;
    if (f.fixed !== null) c.fixable++;
  }
  return c;
}
