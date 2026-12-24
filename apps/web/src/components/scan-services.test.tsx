import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { I18nProvider } from "../i18n/provider";
import { ScanServices, serviceEntries, unitLogo } from "./scan-services";
import type { ScanService } from "../lib/types";

afterEach(cleanup);

const svc = (unit: string, running?: boolean, kind: ScanService["kind"] = "web"): ScanService => ({ unit, kind, enabled: true, running });
const php = ["7.1", "7.4", "8.0", "8.5"].map((v) => svc(`php${v}-fpm`, v !== "7.4", "php"));

describe("ScanServices", () => {
  it("groups the PHP-FPM versions into one card that opens to show each, the stopped one first", () => {
    render(<I18nProvider><ScanServices services={[svc("nginx", true), ...php]} /></I18nProvider>);
    const list = screen.getByRole("list", { name: "Services" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    const group = within(list).getByRole("button", { name: /PHP-FPM 7\.1-8\.5 ×4/ });
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(within(group).getByText("1 stopped")).toBeTruthy();
    expect(within(group).getByText("3 running")).toBeTruthy();
    expect(screen.queryByText("php8.0-fpm")).toBeNull();
    fireEvent.click(group);
    expect(group.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByText(/^php.*-fpm$/).map((e) => e.textContent)).toEqual(["php7.4-fpm", "php7.1-fpm", "php8.0-fpm", "php8.5-fpm"]);
  });

  it("puts stopped services first, in red, with the word", () => {
    render(<I18nProvider><ScanServices services={[svc("nginx", true), svc("mariadb", false, "database"), svc("varnish", true)]} /></I18nProvider>);
    const cards = within(screen.getByRole("list", { name: "Services" })).getAllByRole("listitem");
    expect(cards.map((c) => c.querySelector(".mono")?.textContent)).toEqual(["mariadb", "nginx", "varnish"]);
    expect(within(cards[0]).getByText("Stopped").getAttribute("style")).toContain("var(--c-r)");
    expect(cards[0].querySelector("img")?.getAttribute("src")).toBe("/icons/mariadb.svg");
    expect(cards[2].querySelector("img")).toBeNull(); // no vendored logo: a plain glyph
    expect(cards[2].querySelector("svg")).not.toBeNull();
  });

  it("leaves a single PHP-FPM unit as its own card", () => {
    expect(serviceEntries([svc("php8.2-fpm", true, "php")]).map((e) => e.key)).toEqual(["php8.2-fpm"]);
  });

  it("finds a logo only for units it knows", () => {
    expect([unitLogo("redis-server"), unitLogo("php-fpm"), unitLogo("pm2-deploy"), unitLogo("constructor"), unitLogo("varnish")]).toEqual(["redis", "php", "pm2", null, null]);
  });
});
