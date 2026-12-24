import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import type { ScanSite } from "../lib/types";
import { ScanSites, siteGroups } from "./scan-sites";

afterEach(cleanup);

const site = (name: string, over: Partial<ScanSite> = {}): ScanSite => ({ server: "nginx", names: [name], root: `/srv/${name}`, kind: "php", php: "8.2", ssl: true, ...over });
const show = (sites: ScanSite[]) => render(<I18nProvider><ScanSites sites={sites} /></I18nProvider>);
const cards = () => within(screen.getByRole("list", { name: "Websites" })).queryAllByRole("listitem").map((li) => li.textContent);

const MIXED = [
  site("old.example.com", { php: "7.4" }), site("a.example.com"), site("b.example.com"), site("new.example.com", { php: "8.10" }), site("unknown.example.com", { php: undefined }),
  site("api.example.com", { kind: "proxy", php: undefined, port: 3000 }), site("docs.example.com", { kind: "static", php: undefined, server: "apache", ssl: false }),
];

describe("ScanSites", () => {
  it("groups by PHP version, newest first, then apps and static sites", () => {
    expect(siteGroups(MIXED)).toEqual([
      { id: "php 8.10", count: 1 }, { id: "php 8.2", count: 2 }, { id: "php 7.4", count: 1 }, { id: "php", count: 1 }, { id: "proxy", count: 1 }, { id: "static", count: 1 },
    ]);
  });

  it("filters by what the sites are built with, and back", () => {
    show(MIXED);
    expect(cards()).toHaveLength(7);
    const chip = screen.getByRole("button", { name: "PHP 8.2 2" });
    fireEvent.click(chip);
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    expect(cards().map((c) => c!.slice(0, 13))).toEqual(["a.example.com", "b.example.com"]);
    fireEvent.click(chip);
    expect(cards()).toHaveLength(7);
  });

  it("opens a site with the scheme it serves; a catch-all name is no link", () => {
    show([...MIXED, site("_", { names: ["_"] }), site("*.wild.example.com", { names: ["*.wild.example.com", "wild.example.com"] }), site("203.0.113.5", { names: ["203.0.113.5", "named.example.com"] })]);
    expect(screen.getByRole("link", { name: "a.example.com" }).getAttribute("href")).toBe("https://a.example.com");
    expect(screen.getByRole("link", { name: "docs.example.com" }).getAttribute("href")).toBe("http://docs.example.com");
    expect(screen.getByRole("link", { name: "wild.example.com" }).getAttribute("href")).toBe("https://wild.example.com");
    expect(screen.getByRole("link", { name: "named.example.com" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "_" })).toBeNull();
    expect(screen.getByText("App on 3000")).toBeTruthy();
  });

  it("finds a site by any of its names and starts with the first 24 of a long list", () => {
    show(Array.from({ length: 30 }, (_, i) => site(`s${i}.example.com`, i === 29 ? { names: ["s29.example.com", "shop.example.net"] } : {})));
    expect(cards()).toHaveLength(24);
    const find = screen.getByRole("searchbox", { name: "Find a website" });
    fireEvent.change(find, { target: { value: "SHOP" } });
    expect(cards()).toHaveLength(1);
    fireEvent.change(find, { target: { value: "nothing" } });
    expect(screen.getByRole("status").textContent).toBe("No website matches.");
    fireEvent.change(find, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Show all 30" }));
    expect(cards()).toHaveLength(30);
  });

  it("two sites that share their first name stay apart when the list is filtered", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined); // React reports two rows with one key here
    show([site("a.example.com", { kind: "static", php: undefined, root: "" }), site("a.example.com", { names: ["a.example.com", "www.a.example.com"], kind: "proxy", php: undefined, root: "" })]);
    fireEvent.click(screen.getByRole("button", { name: "Static 1" }));
    expect(cards()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "App 1" }));
    expect(cards()[0]).toContain("www.a.example.com");
    fireEvent.click(screen.getByRole("button", { name: "App 1" }));
    expect(cards()).toHaveLength(2);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("keeps the search box, and drops a picked group that is gone, when the list gets short", () => {
    const many = Array.from({ length: 12 }, (_, i) => site(`s${i}.example.com`, { php: i === 0 ? "7.4" : "8.2" }));
    const view = show(many);
    fireEvent.click(screen.getByRole("button", { name: "PHP 7.4 1" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz" } });
    view.rerender(<I18nProvider><ScanSites sites={many.slice(1, 4)} /></I18nProvider>);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    expect(cards()).toHaveLength(3);
  });

  it("shows no filter for a single small group", () => {
    show([site("a.example.com")]);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });
});
