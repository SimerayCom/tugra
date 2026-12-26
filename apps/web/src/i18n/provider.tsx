"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { activeT, setActiveLocale } from "./active";
import en from "./locales/en";
import { DEFAULT_LOCALE, LOCALES, readyLocales, startLanguage, type Locale } from "./registry";
import type { Vars } from "./translate";

export { DEFAULT_LOCALE };

type TFn = (key: string, vars?: Vars) => string;

type I18n = {
  lang: string;
  t: TFn;
  /** The languages on offer; with one there is nothing to choose. */
  languages: readonly Locale[];
  /** Loads the language and then shows it. Rejects when it cannot be loaded; the panel then stays as it is. */
  setLang: (l: string) => Promise<void>;
};

const Ctx = createContext<I18n>({ lang: DEFAULT_LOCALE, t: (k) => k, languages: [], setLang: async () => {} });

const STORAGE_KEY = "tugra.lang";

function savedLanguage(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveLanguage(l: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, l);
  } catch {
    /* private window or blocked storage: the choice lasts until the page is closed */
  }
}

export function I18nProvider({ children, locales = LOCALES }: { children: ReactNode; locales?: readonly Locale[] }) {
  // The server renders English, so the first render here does too; the chosen language follows.
  const [lang, setShown] = useState(DEFAULT_LOCALE);
  const languages = useMemo(() => readyLocales(locales), [locales]);
  const asked = useRef(0);

  const show = useCallback(
    async (id: string) => {
      const locale = languages.find((l) => l.id === id);
      if (!locale) return false;
      const turn = ++asked.current;
      const messages = await locale.load();
      if (turn !== asked.current) return false; // another language was chosen while this one loaded
      setActiveLocale(id, messages);
      document.documentElement.lang = id;
      setShown(id);
      return true;
    },
    [languages],
  );

  useEffect(() => {
    const id = startLanguage(savedLanguage(), navigator.languages ?? [navigator.language], languages);
    if (id !== DEFAULT_LOCALE) void show(id).catch(() => {}); // stays English; the next visit tries again
    return () => {
      asked.current++;
      setActiveLocale(DEFAULT_LOCALE, en);
    };
  }, [languages, show]);

  const setLang = useCallback(async (id: string) => { if (await show(id)) saveLanguage(id); }, [show]);

  // A new `t` per language, so whatever remembers a text by its `t` writes it again.
  const t = useMemo<TFn>(() => (key, vars) => activeT(key, vars), [lang]); // eslint-disable-line react-hooks/exhaustive-deps
  const value = useMemo<I18n>(() => ({ lang, t, languages, setLang }), [lang, t, languages, setLang]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useT = (): TFn => useContext(Ctx).t;
export const useI18n = () => useContext(Ctx);
