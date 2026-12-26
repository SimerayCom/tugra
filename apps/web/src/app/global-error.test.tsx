import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import GlobalError from "./global-error";
import { setActiveLocale } from "../i18n/active";
import en from "../i18n/locales/en";

afterEach(() => {
  cleanup();
  setActiveLocale("en", en);
  vi.restoreAllMocks();
});
const show = (reset = vi.fn()) => {
  vi.spyOn(console, "error").mockImplementation(() => {}); // the page logs the error, and <html> inside a test's <div> is warned about
  render(<GlobalError error={new Error("boom")} reset={reset} />);
  return reset;
};

describe("the page shown when the whole panel fails", () => {
  it("says what happened and offers to reload", () => {
    const reset = show();
    expect(screen.getByText("Something went wrong")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reset).toHaveBeenCalledTimes(1);
  });
  it("speaks the language that was on the screen, and English for a text that language lacks", () => {
    setActiveLocale("xx", { common: { crash: { title: "Bir sorun oldu" } } });
    show();
    expect(screen.getByText("Bir sorun oldu")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });
});
