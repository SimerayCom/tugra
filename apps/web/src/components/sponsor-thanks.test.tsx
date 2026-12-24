import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SponsorThanks } from "./sponsor-thanks";
import { I18nProvider } from "../i18n/provider";
import { SPONSOR_THANKS_KEY, claimSponsorGlow } from "../lib/sponsor";

const mocks = vi.hoisted(() => ({ edition: { ready: true, isPro: false } }));
vi.mock("../hooks/useIsPro", () => ({ useIsPro: () => mocks.edition }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  mocks.edition = { ready: true, isPro: false };
});

const show = (subject: string) => render(<I18nProvider><SponsorThanks subject={subject} /></I18nProvider>);

describe("the thank-you note", () => {
  it("shows once per browser, stays with that run, and is gone for good once dismissed", () => {
    show("run:a");
    expect(screen.getByRole("link", { name: "Sponsor" }).getAttribute("href")).toBe("https://github.com/sponsors/mrcandev");
    cleanup();
    show("run:b");
    expect(screen.queryByTestId("sponsor-thanks")).toBeNull();
    cleanup();
    show("run:a");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss this note" }));
    expect(screen.queryByTestId("sponsor-thanks")).toBeNull();
    cleanup();
    show("run:a");
    expect(screen.queryByTestId("sponsor-thanks")).toBeNull();
  });

  it("is never drawn on a licensed instance or before the edition is known", () => {
    for (const edition of [{ ready: true, isPro: true }, { ready: false, isPro: false }]) {
      mocks.edition = edition;
      show("run:a");
      expect(screen.queryByTestId("sponsor-thanks")).toBeNull();
      cleanup();
    }
    expect(localStorage.getItem(SPONSOR_THANKS_KEY)).toBeNull();
  });
});

describe("the pill's glow", () => {
  it("is claimed once a day", () => {
    expect(claimSponsorGlow(new Date(2026, 0, 1, 9))).toBe(true);
    expect(claimSponsorGlow(new Date(2026, 0, 1, 23))).toBe(false);
    expect(claimSponsorGlow(new Date(2026, 0, 2, 0))).toBe(true);
  });

  it("is not used when the person prefers reduced motion", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    expect(claimSponsorGlow(new Date(2026, 0, 3))).toBe(false);
    vi.unstubAllGlobals();
  });
});
