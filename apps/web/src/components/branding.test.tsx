import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { PoweredBy, BrandingContext } from "./branding";
import { I18nProvider } from "../i18n/provider";

afterEach(cleanup);
const show = (hidePoweredBy: boolean) =>
  render(
    <I18nProvider>
      <BrandingContext.Provider value={{ name: null, logoUrl: null, faviconUrl: null, accentColor: null, hidePoweredBy }}>
        <PoweredBy />
      </BrandingContext.Provider>
    </I18nProvider>,
  );

describe("PoweredBy: the sign-in pages offer the source (AGPL-3.0 §13)", () => {
  it("links the source code next to the attribution", () => {
    show(false);
    const a = screen.getByRole("link", { name: "Source code" });
    expect(a.getAttribute("href")).toBe("https://github.com/SimerayCom/tugra");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });
  it("keeps the source link when a white-labelled instance hides the attribution", () => {
    show(true);
    const a = screen.getByRole("link", { name: "Source code" });
    expect(a.getAttribute("href")).toBe("https://github.com/SimerayCom/tugra");
    expect(screen.queryByRole("link", { name: "Tugra" })).toBeNull();
    expect(screen.queryByText(/Powered by/)).toBeNull();
  });
  it("shows the Tugra attribution link when it is not hidden", () => {
    show(false);
    expect(screen.getByRole("link", { name: "Tugra" })).toBeTruthy();
    expect(screen.getByText(/Powered by/)).toBeTruthy();
  });
});
