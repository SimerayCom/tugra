import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { literals } from "../../scripts/i18n/literals.mjs";

const SRC = path.resolve(__dirname, "..");
const files = readdirSync(SRC, { recursive: true }).map(String).filter((f) => f.endsWith(".tsx") && !f.includes(".test."));
const textsOf = (source: string): string[] => literals(ts, "x.tsx", source).map((f) => f.text);

describe("texts written straight into a component", () => {
  it("are found between tags, in attributes a person meets, and in toasts", () => {
    expect(textsOf(`const a = <p>Saved</p>;`)).toEqual(["Saved"]);
    expect(textsOf(`const a = <p title="Remove this server">x</p>;`)).toEqual(["Remove this server"]);
    expect(textsOf("const a = <p aria-label={busy ? `remove the ${x}` : t('k')}>x</p>;")).toEqual(["remove the …"]);
    expect(textsOf(`toast("Could not save", "error");`)).toEqual(["Could not save"]);
  });

  it("leave alone what is not a sentence: names, examples, class names, keys", () => {
    expect(textsOf(`const a = <p className="row big wide" placeholder="ghcr.io">Tugra · {t("a.b")}</p>;`)).toEqual([]);
    expect(textsOf(`const a = <i title="nginx:alpine">CPU</i>;`)).toEqual([]);
    expect(textsOf("const a = <style>{`.row { animation: spin linear infinite; }`}</style>;")).toEqual([]);
    expect(textsOf("const a = <textarea placeholder={`http:\\n  middlewares: rate limit of one`} />;")).toEqual([]);
  });

  it("no component has one: every text comes from a locale file", () => {
    expect(files.length).toBeGreaterThan(200);
    const bad = files.flatMap((f) => literals(ts, f, readFileSync(path.join(SRC, f), "utf8")).map((x) => `${f}:${x.line} ${x.text}`));
    expect(bad).toEqual([]);
  });
});
