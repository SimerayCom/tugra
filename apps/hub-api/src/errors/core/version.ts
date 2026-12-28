/**
 * Is one release older than another? Understands `1.4.2`, `v1.4.2-beta.3`, `1.4.2 (381)`, `1.4.2+381` and plain build numbers. A commit id
 * says nothing about order: the answer is then null, and the caller must not guess.
 */
interface Version {
  numbers: number[];
  pre: (string | number)[];
  build: number | null;
}

const FORM = /^v?(\d{1,10}(?:\.\d{1,10}){1,4})(?:-([0-9A-Za-z.-]{1,64}))?(?:\+([0-9A-Za-z.-]{1,64})| ?\((\d{1,15})\))?$/;

function parse(v: string): Version | null {
  const s = v.trim();
  if (/^\d{1,15}$/.test(s)) return { numbers: [Number(s)], pre: [], build: null };
  const m = FORM.exec(s);
  if (!m) return null;
  const build = m[4] ?? (m[3] && /^\d{1,15}$/.test(m[3]) ? m[3] : null);
  return {
    numbers: m[1]!.split(".").map(Number),
    pre: m[2] ? m[2].split(".").map((p) => (/^\d{1,15}$/.test(p) ? Number(p) : p)) : [],
    build: build === null ? null : Number(build),
  };
}

const sign = (n: number): number => (n < 0 ? -1 : n > 0 ? 1 : 0);

function comparePre(a: Version["pre"], b: Version["pre"]): number {
  if (!a.length || !b.length) return sign(b.length - a.length); // 1.0.0 comes after 1.0.0-beta
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return sign(x - y);
    if (typeof x !== typeof y) return typeof x === "number" ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** -1, 0 or 1; null when the two cannot be put in an order. */
export function compareReleases(a: string, b: string): number | null {
  if (a.trim() === b.trim()) return 0;
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  // a build number and a version number are two different counts
  if ((x.numbers.length === 1) !== (y.numbers.length === 1)) return null;
  for (let i = 0; i < Math.max(x.numbers.length, y.numbers.length); i++) {
    const d = (x.numbers[i] ?? 0) - (y.numbers[i] ?? 0);
    if (d) return sign(d);
  }
  const pre = comparePre(x.pre, y.pre);
  if (pre) return pre;
  return x.build !== null && y.build !== null ? sign(x.build - y.build) : 0;
}
