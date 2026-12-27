import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "globals.css"), "utf8");
const block = (selector: string): Record<string, string> => {
  const from = css.indexOf(selector);
  if (from < 0) throw new Error(`${selector} not found`);
  return Object.fromEntries([...css.slice(from, css.indexOf("\n}", from)).matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
};
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (c: number[]) => {
  const [r, g, b] = c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: number[], b: number[]) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const wash = (color: number[], on: number[], share: number) => color.map((v, i) => v * share + on[i] * (1 - share));

const SURFACES = ["--c-bg", "--c-sb", "--c-sur", "--c-el"];
const WORDS = ["--c-g", "--c-am", "--c-r", "--c-run"];
const badge = readFileSync(join(__dirname, "../components/reui/badge.tsx"), "utf8");
/** The words on a badge and the wash they stand on, as components/reui/badge.tsx mixes them (dark: has its own share). */
const BADGES = { "--c-g": "success", "--c-am": "warning", "--c-r": "destructive", "--c-run": "info", "--c-a": "primary" } as const;

describe.each([["dark", ':root,\n[data-theme="dark"]'], ["light", '[data-theme="light"] {']])("%s theme tokens", (_name, selector) => {
  const t = block(selector);

  it.each([...WORDS, "--c-lapis", "--c-tx", "--c-tx2", "--c-tx3"])("%s reads as text on every surface (4.5:1)", (token) => {
    for (const s of SURFACES) expect(contrast(rgb(t[token]), rgb(t[s])), `${token} on ${s}`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(Object.keys(BADGES) as (keyof typeof BADGES)[])("%s reads as text on its own badge wash (4.5:1)", (token) => {
    const name = BADGES[token];
    const line = badge.slice(badge.indexOf(`"${name}-light":`));
    const share = Number(line.match(new RegExp(_name === "dark" ? `dark:bg-${name}/(\\d+)` : `[" ]bg-${name}/(\\d+)`))![1]) / 100;
    for (const s of SURFACES) expect(contrast(rgb(t[token]), wash(rgb(t[token]), rgb(t[s]), share)), `${token} badge on ${s}`).toBeGreaterThanOrEqual(4.5);
  });

  it("the words of a neutral badge read on its own wash (4.5:1)", () => {
    const share = _name === "dark" ? Number(badge.match(/outline: "[^"]*dark:bg-input\/(\d+)/)![1]) / 100 : 0;
    for (const s of SURFACES) expect(contrast(rgb(t["--c-tx2"]), wash(rgb(t["--c-ctl"]), rgb(t[s]), share)), `neutral badge on ${s}`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(["--c-g-mark", "--c-am-mark", "--c-r-mark", "--c-run", "--c-ctl"])("%s is visible as a mark or an outline (3:1)", (token) => {
    for (const s of SURFACES) expect(contrast(rgb(t[token]), rgb(t[s])), `${token} on ${s}`).toBeGreaterThanOrEqual(3);
  });

  it("keeps running work, a warning and the accent apart", () => {
    expect(new Set([t["--c-run"], t["--c-am"], t["--c-a"]]).size).toBe(3);
  });
});
