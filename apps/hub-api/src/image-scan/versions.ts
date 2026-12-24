/**
 * Package version order of the two distribution families an image scan covers. Written from the published rules (Debian policy
 * 5.6.12, apk-tools' version format); the examples in versions.spec.ts are the ones those rules decide.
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
