import en from "./locales/en";
import { ownText, translate, type Messages, type Vars } from "./translate";

/**
 * The language the panel is shown in, for code that runs outside React (formatters, the API client, toasts of failed
 * requests). I18nProvider keeps it in step with what is on the screen; components use useT().
 */
let active: { lang: string; messages: Messages } = { lang: "en", messages: en };

export function setActiveLocale(lang: string, messages: Messages): void {
  active = { lang, messages };
}

export const activeLanguage = (): string => active.lang;

const warned = new Set<string>();
/** In development a text a language lacks is said once in the console, because on the screen it reads as plain English. */
function warnMissing(key: string): void {
  if (process.env.NODE_ENV !== "development" || active.lang === "en") return;
  const id = `${active.lang}:${key}`;
  if (warned.has(id)) return;
  warned.add(id);
  console.warn(`i18n: "${key}" has no text in "${active.lang}"`);
}

export const activeT = (key: string, vars?: Vars): string =>
  translate(active.messages, key, vars, { lang: active.lang, fallback: en, onMissing: warnMissing });

/**
 * What the hub says about a failed request, in the language of the panel. The hub answers in English; an answer with a
 * stable `code` has a text here (`errors.code.*`). In English, and in a language without that text, the hub's own
 * sentence stays: it says more ("the server alpha is offline") than a general one could.
 */
export function hubErrorText(code: string | undefined, message: string): string {
  if (!code || active.lang === "en") return message;
  return ownText(active.messages, `errors.code.${code}`) ?? message;
}
