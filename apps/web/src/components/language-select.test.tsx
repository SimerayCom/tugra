import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../i18n/locales/en";
import { I18nProvider } from "../i18n/provider";
import type { Locale } from "../i18n/registry";
import * as toasts from "../lib/toast-bus";
import { AuthLanguage } from "./language-select";

const english: Locale = { id: "en", name: "English", ready: true, load: async () => en };
const turkish = (over: Partial<Locale> = {}): Locale => ({ id: "tr", name: "Türkçe", ready: true, load: async () => ({ common: { language: { title: "Dil" } } }), ...over });
const show = (...locales: Locale[]) => render(<I18nProvider locales={locales}><AuthLanguage /></I18nProvider>);

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(window.navigator, "languages", "get").mockReturnValue(["en-US"]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the language choice", () => {
  it("is not shown while there is one language, or the other one is not finished", () => {
    const { container } = show(english, turkish({ ready: false }));
    expect(container.innerHTML).toBe("");
  });

  it("names each language in its own words and changes the page at once", async () => {
    show(english, turkish());
    const select = screen.getByLabelText("Language");
    expect([...select.querySelectorAll("option:not([disabled])")].map((o) => o.textContent)).toEqual(["English", "Türkçe"]);
    await act(async () => { fireEvent.change(select, { target: { value: "tr" } }); });
    expect(screen.getByLabelText("Dil")).toHaveValue("tr");
  });

  it("says so when the language cannot be loaded, and keeps the one on the screen", async () => {
    const toast = vi.spyOn(toasts, "emitToast");
    show(english, turkish({ load: () => Promise.reject(new Error("offline")) }));
    await act(async () => { fireEvent.change(screen.getByLabelText("Language"), { target: { value: "tr" } }); });
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("could not be loaded"), "error");
    expect(screen.getByLabelText("Language")).toHaveValue("en");
    expect(screen.getByLabelText("Language")).toBeEnabled();
  });
});
