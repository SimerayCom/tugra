import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { relativeTime } from "../lib/fleet";
import { activeLanguage, activeT } from "./active";
import en from "./locales/en";
import { I18nProvider, useI18n } from "./provider";
import { LOCALES, readyLocales, startLanguage, type Locale } from "./registry";

const loc = (id: string, over: Partial<Locale> = {}): Locale => ({ id, name: id, ready: true, load: async () => en, ...over });
const german = { nav: { dashboard: "Übersicht" }, common: { time: { justNow: "gerade eben" } } };
const OFFERED = [loc("en"), loc("de", { load: async () => german }), loc("tr", { ready: false })];

let api: ReturnType<typeof useI18n>;
function Probe() {
  api = useI18n();
  return <p>{api.t("nav.dashboard")} / {api.t("servers.title")}</p>;
}
const show = (locales: readonly Locale[] = OFFERED) => render(<I18nProvider locales={locales}><Probe /></I18nProvider>);
const browser = (...tags: string[]) => vi.spyOn(window.navigator, "languages", "get").mockReturnValue(tags);

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = "en";
  browser("en-US", "en");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the language a visit starts in", () => {
  it("is the saved one, else the first the browser asks for that is offered, else English", () => {
    const offered = [loc("en"), loc("tr"), loc("es-419"), loc("pt-BR")];
    expect(startLanguage("tr", ["en-US"], offered)).toBe("tr");
    expect(startLanguage("xx", ["tr-TR", "en"], offered)).toBe("tr");
    expect(startLanguage(null, ["ko-KR", "es-MX"], offered)).toBe("es-419");
    expect(startLanguage(null, ["PT-br"], offered)).toBe("pt-BR");
    expect(startLanguage(null, ["ko"], offered)).toBe("en");
    expect(startLanguage("en", ["tr"], offered)).toBe("en"); // a choice beats the browser
  });

  it("never is one that is not finished", async () => {
    localStorage.setItem("tugra.lang", "tr");
    browser("tr-TR");
    show();
    await act(async () => {});
    expect(api.lang).toBe("en");
    expect(api.languages.map((l) => l.id)).toEqual(["en", "de"]);
    await act(() => api.setLang("tr"));
    expect(api.lang).toBe("en");
  });

  it("follows the browser on a first visit", async () => {
    browser("de-AT", "en");
    show();
    expect(await screen.findByText(/Übersicht/)).toBeTruthy();
    expect(localStorage.getItem("tugra.lang")).toBeNull(); // found, not chosen
  });
});

describe("choosing a language", () => {
  it("shows it, keeps it, names it on the page, and fills what it lacks with English", async () => {
    show();
    expect(screen.getByText("Dashboard / Servers")).toBeTruthy();
    await act(() => api.setLang("de"));
    expect(screen.getByText("Übersicht / Servers")).toBeTruthy();
    expect(document.documentElement.lang).toBe("de");
    expect(localStorage.getItem("tugra.lang")).toBe("de");
  });

  it("reaches the code outside React, and lets go of it with the page", async () => {
    const { unmount } = show();
    await act(() => api.setLang("de"));
    expect(activeLanguage()).toBe("de");
    expect(relativeTime(new Date().toISOString())).toBe("gerade eben");
    unmount();
    expect(activeT("nav.dashboard")).toBe("Dashboard");
  });

  it("stays as it is when the texts cannot be loaded", async () => {
    show([loc("en"), loc("de", { load: () => Promise.reject(new Error("offline")) })]);
    await act(async () => { await expect(api.setLang("de")).rejects.toThrow("offline"); });
    expect(api.lang).toBe("en");
    expect(localStorage.getItem("tugra.lang")).toBeNull();
  });

  it("the last choice wins, whichever loads first", async () => {
    let finish!: () => void;
    show([loc("en"), loc("de", { load: () => new Promise((r) => { finish = () => r(german); }) })]);
    let slow!: Promise<void>;
    act(() => { slow = api.setLang("de"); });
    await act(() => api.setLang("en"));
    await act(async () => { finish(); await slow; });
    expect(api.lang).toBe("en");
    expect(localStorage.getItem("tugra.lang")).toBe("en");
  });

  it("works where the browser blocks its storage", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    show();
    await act(() => api.setLang("de"));
    await waitFor(() => expect(api.lang).toBe("de"));
  });
});

it("the panel itself offers English, and has the Turkish texts ready to load", async () => {
  expect(readyLocales().map((l) => l.id)).toEqual(["en"]);
  expect(await LOCALES.find((l) => l.id === "tr")!.load()).toHaveProperty("attention");
});
