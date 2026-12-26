export type Messages = Record<string, unknown>;
export type Vars = Record<string, string | number>;

const PLURAL_FORMS: ReadonlySet<string> = new Set(["zero", "one", "two", "few", "many", "other"]);
export type PluralText = { other: string } & Partial<Record<"zero" | "one" | "two" | "few" | "many", string>>;

/** A text with one sentence per plural form ({ "one": "{n} server", "other": "{n} servers" }) instead of a single one. */
export function isPlural(v: unknown): v is PluralText {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const entries = Object.entries(v);
  return typeof (v as Messages).other === "string" && entries.every(([k, s]) => PLURAL_FORMS.has(k) && typeof s === "string");
}

const rules = new Map<string, Intl.PluralRules>();
function pluralForm(lang: string, n: number): Intl.LDMLPluralRule {
  let r = rules.get(lang);
  if (!r) rules.set(lang, (r = new Intl.PluralRules(lang)));
  return r.select(n);
}

/** What decides the plural form: `n` or `count`. A number already written for display ("1,234", or "1.234" in other languages) counts as many. */
function amount(vars: Vars | undefined): number {
  const v = vars?.n ?? vars?.count;
  if (typeof v === "string") return /^\d+$/.test(v) ? Number(v) : NaN;
  return v !== undefined && Number.isFinite(v) ? v : NaN;
}

function lookup(dict: Messages, key: string, vars: Vars | undefined, lang: string): string | null {
  const raw = key.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Messages)[k] : undefined), dict);
  if (typeof raw === "string") return raw;
  if (!isPlural(raw)) return null;
  const n = amount(vars);
  return (Number.isNaN(n) ? undefined : raw[pluralForm(lang, n)]) ?? raw.other;
}

/** The plain text `dict` itself has for a key, or null: no English in its place. */
export const ownText = (dict: Messages, key: string): string | null => lookup(dict, key, undefined, "en");

export type TranslateOptions = {
  /** Language of `dict`: it picks the plural form. */
  lang?: string;
  /** The English texts, read when `dict` does not have the key. */
  fallback?: Messages;
  /** Called with a key `dict` does not have. */
  onMissing?: (key: string) => void;
};

/**
 * Resolve a dotted key (e.g. "servers.title") in a nested messages object and interpolate {vars}. A key that is
 * missing is read from `fallback`; missing there too, the key itself is returned (so gaps are visible). The values
 * are put in once and as they are: a "$&" or a "{name}" inside one is text.
 */
export function translate(dict: Messages, key: string, vars?: Vars, { lang = "en", fallback, onMissing }: TranslateOptions = {}): string {
  let raw = lookup(dict, key, vars, lang);
  if (raw === null) {
    onMissing?.(key);
    raw = fallback ? lookup(fallback, key, vars, "en") : null;
  }
  if (raw === null) return key;
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (hole, name: string) => (Object.hasOwn(vars, name) ? String(vars[name]) : hole));
}
