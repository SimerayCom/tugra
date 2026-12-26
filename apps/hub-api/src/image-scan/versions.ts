/**
 * Version order of what an image scan covers. Written from the published rules (Debian policy 5.6.12, apk-tools' version format,
 * semver 2.0 for npm, PEP 440 for Python); the examples in versions.spec.ts are the ones those rules decide.
 */

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

/** dpkg's order of one character in a non-digit run: `~` before the end of the string, letters before everything else. */
function dpkgOrder(c: string | undefined): number {
  if (c === undefined || isDigit(c)) return 0;
  if (c === "~") return -1;
  const code = c.charCodeAt(0);
  return /[A-Za-z]/.test(c) ? code : code + 256;
}

/** Compare two digit runs of any length without going through a number (a date or a hash count can pass 2^53). */
function cmpDigits(a: string, b: string): number {
  const x = a.replace(/^0+/, "");
  const y = b.replace(/^0+/, "");
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x === y ? 0 : x < y ? -1 : 1;
}

function digitsAt(s: string, from: number): string {
  let end = from;
  while (isDigit(s[end])) end++;
  return s.slice(from, end);
}

function dpkgPart(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    while ((i < a.length && !isDigit(a[i])) || (j < b.length && !isDigit(b[j]))) {
      const d = dpkgOrder(a[i]) - dpkgOrder(b[j]);
      if (d !== 0) return d < 0 ? -1 : 1;
      i++;
      j++;
    }
    const x = digitsAt(a, i);
    const y = digitsAt(b, j);
    const d = cmpDigits(x, y);
    if (d !== 0) return d;
    i += x.length;
    j += y.length;
  }
  return 0;
}

function dpkgSplit(v: string): { epoch: string; upstream: string; revision: string } {
  const colon = v.indexOf(":");
  const epoch = colon > 0 && /^\d+$/.test(v.slice(0, colon)) ? v.slice(0, colon) : "0";
  const rest = colon > 0 && /^\d+$/.test(v.slice(0, colon)) ? v.slice(colon + 1) : v;
  const dash = rest.lastIndexOf("-");
  return dash < 0 ? { epoch, upstream: rest, revision: "" } : { epoch, upstream: rest.slice(0, dash), revision: rest.slice(dash + 1) };
}

/** -1, 0 or 1: `a` is older than, equal to or newer than `b` in dpkg's order. */
export function compareDpkg(a: string, b: string): number {
  const x = dpkgSplit(a);
  const y = dpkgSplit(b);
  return cmpDigits(x.epoch, y.epoch) || dpkgPart(x.upstream, y.upstream) || dpkgPart(x.revision, y.revision);
}

/** apk's suffixes: the first four come before the plain version, the others after it. */
const APK_SUFFIX: Readonly<Record<string, number>> = { alpha: -4, beta: -3, pre: -2, rc: -1, cvs: 1, svn: 2, git: 3, hg: 4, p: 5 };

const APK_VERSION = /^(\d+(?:\.\d+)*)([a-z]?)((?:_(?:alpha|beta|pre|rc|cvs|svn|git|hg|p)\d*)*)(?:~[0-9a-f]+)?(?:-r(\d+))?$/;

interface ApkVersion {
  numbers: string[];
  letter: string;
  suffixes: Array<{ rank: number; n: string }>;
  release: string;
}

function parseApk(v: string): ApkVersion | null {
  const m = APK_VERSION.exec(v);
  if (!m) return null;
  const suffixes = [...(m[3] ?? "").matchAll(/_([a-z]+)(\d*)/g)].map((s) => ({ rank: APK_SUFFIX[s[1]!] ?? 0, n: s[2] || "0" }));
  return { numbers: m[1]!.split("."), letter: m[2] ?? "", suffixes, release: m[4] ?? "0" };
}

/** One dotted number: after the first, a run that starts with 0 is read as a fraction (1.01 is older than 1.1), like apk does. */
function apkNumber(a: string, b: string, first: boolean): number {
  if (!first && (a.startsWith("0") || b.startsWith("0"))) return a === b ? 0 : a < b ? -1 : 1;
  return cmpDigits(a, b);
}

/** Like compareDpkg for apk versions; null when either is not one (the caller must not guess). */
export function compareApk(a: string, b: string): number | null {
  const x = parseApk(a);
  const y = parseApk(b);
  if (!x || !y) return null;
  for (let i = 0; i < Math.max(x.numbers.length, y.numbers.length); i++) {
    const p = x.numbers[i];
    const q = y.numbers[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const d = apkNumber(p, q, i === 0);
    if (d !== 0) return d;
  }
  if (x.letter !== y.letter) return x.letter < y.letter ? -1 : 1;
  for (let i = 0; i < Math.max(x.suffixes.length, y.suffixes.length); i++) {
    const p = x.suffixes[i] ?? { rank: 0, n: "0" };
    const q = y.suffixes[i] ?? { rank: 0, n: "0" };
    if (p.rank !== q.rank) return p.rank < q.rank ? -1 : 1;
    const d = cmpDigits(p.n, q.n);
    if (d !== 0) return d;
  }
  return cmpDigits(x.release, y.release);
}

const SEMVER = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** npm's order; null when either is not a version. Build metadata does not count. */
export function compareSemver(a: string, b: string): number | null {
  const x = SEMVER.exec(a);
  const y = SEMVER.exec(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const d = cmpDigits(x[i] ?? "0", y[i] ?? "0");
    if (d !== 0) return d;
  }
  const p = x[4]?.split(".");
  const q = y[4]?.split(".");
  // a pre-release comes before its release
  if (!p || !q) return p ? -1 : q ? 1 : 0;
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const m = p[i];
    const n = q[i];
    if (m === undefined) return -1;
    if (n === undefined) return 1;
    if (m === n) continue;
    const mNum = /^\d+$/.test(m);
    const nNum = /^\d+$/.test(n);
    if (mNum && nNum) {
      const d = cmpDigits(m, n);
      if (d !== 0) return d;
    } else if (mNum !== nNum) return mNum ? -1 : 1;
    else return m < n ? -1 : 1;
  }
  return 0;
}

const PEP440 =
  /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(alpha|beta|preview|pre|rc|a|b|c)[-_.]?(\d*))?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d*))?(?:[-_.]?(dev)[-_.]?(\d*))?(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?$/;
const PRE: Readonly<Record<string, number>> = { alpha: 1, a: 1, beta: 2, b: 2, rc: 3, c: 3, pre: 3, preview: 3 };

/** PEP 440's order; null when either is not such a version. The local part ("+cu118") is left out: an advisory speaks of the public version. */
export function comparePep440(a: string, b: string): number | null {
  const x = PEP440.exec(a.toLowerCase());
  const y = PEP440.exec(b.toLowerCase());
  if (!x || !y) return null;
  const epoch = cmpDigits(x[1] ?? "0", y[1] ?? "0");
  if (epoch !== 0) return epoch;
  const p = x[2]!.split(".");
  const q = y[2]!.split(".");
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const d = cmpDigits(p[i] ?? "0", q[i] ?? "0");
    if (d !== 0) return d;
  }
  // [rank, number] of each part, in the order PEP 440 weighs them: a dev release of the plain version comes before its pre-releases,
  // which come before the version, which comes before its post releases
  const parts = (m: RegExpExecArray): Array<[number, string]> => {
    const pre = m[3] ? PRE[m[3]]! : 0;
    const post = m[5] !== undefined || m[6] !== undefined;
    const dev = m[8] !== undefined;
    return [
      pre ? [pre, m[4] || "0"] : [!post && dev ? 0 : 4, "0"],
      post ? [1, (m[5] ?? m[7]) || "0"] : [0, "0"],
      dev ? [0, m[9] || "0"] : [1, "0"],
    ];
  };
  const u = parts(x);
  const w = parts(y);
  for (let i = 0; i < u.length; i++) {
    const d = u[i]![0] - w[i]![0] || cmpDigits(u[i]![1], w[i]![1]);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}
