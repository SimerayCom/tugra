import en from "./locales/en";
import type { Messages } from "./translate";

export type Locale = {
  /** BCP 47 tag; also the name of the folder under locales/. */
  id: string;
  /** The language's own name, as the picker shows it. */
  name: string;
  /** Offered to people. Only a language that has every English text may set this (i18n/parity.test.ts checks it). */
  ready: boolean;
  load: () => Promise<Messages>;
};

export const DEFAULT_LOCALE = "en";

/** English ships with the page; any other language is its own chunk, fetched when it is chosen. */
export const LOCALES: readonly Locale[] = [
  { id: "en", name: "English", ready: true, load: async () => en },
  { id: "tr", name: "Türkçe", ready: false, load: () => import("./locales/tr").then((m) => m.default) },
];

export const readyLocales = (all: readonly Locale[] = LOCALES): Locale[] => all.filter((l) => l.ready);

const base = (tag: string) => tag.toLowerCase().split("-")[0];

/** The language to start in: the one chosen before, else the first one the browser asks for that is offered, else English. */
export function startLanguage(saved: string | null, wanted: readonly string[], offered: readonly Locale[]): string {
  if (saved && offered.some((l) => l.id === saved)) return saved;
  for (const tag of wanted) {
    const hit = offered.find((l) => l.id.toLowerCase() === tag.toLowerCase()) ?? offered.find((l) => base(l.id) === base(tag));
    if (hit) return hit.id;
  }
  return DEFAULT_LOCALE;
}
