import { describe, it, expect } from "vitest";
import en from "./locales/en";
import { translate } from "./translate";

describe("i18n translate", () => {
  it("resolves a nested namespaced key", () => {
    expect(translate(en, "nav.dashboard")).toBe("Dashboard");
    expect(translate(en, "servers.title")).toBe("Servers");
  });

  it("interpolates variables", () => {
    expect(translate(en, "servers.selected", { n: 3 })).toBe("3 selected");
  });

  it("returns the key itself when missing (gaps stay visible)", () => {
    expect(translate(en, "nope.nope")).toBe("nope.nope");
  });

  it("reads a text the language lacks from English, and says which one", () => {
    const missing: string[] = [];
    const opts = { lang: "tr", fallback: { a: { b: "English {n}" } }, onMissing: (k: string) => missing.push(k) };
    expect(translate({ a: { c: "Türkçe" } }, "a.c", undefined, opts)).toBe("Türkçe");
    expect(translate({ a: { c: "Türkçe" } }, "a.b", { n: 2 }, opts)).toBe("English 2");
    expect(translate({}, "a.x", undefined, opts)).toBe("a.x");
    expect(missing).toEqual(["a.b", "a.x"]);
  });

  it("puts a value in as it is, whatever it contains", () => {
    expect(translate({ k: "{a} then {b}" }, "k", { a: "$& $1 {b}", b: "x" })).toBe("$& $1 {b} then x");
    expect(translate({ k: "{a} {unknown} {toString}" }, "k", { a: 0 })).toBe("0 {unknown} {toString}");
  });

  it("picks the sentence of the number", () => {
    const dict = { k: { one: "{n} server", other: "{n} servers" }, c: { one: "one of {count}", other: "{count} of them" } };
    expect([0, 1, 2].map((n) => translate(dict, "k", { n }))).toEqual(["0 servers", "1 server", "2 servers"]);
    expect(translate(dict, "k", { n: "1,234" })).toBe("1,234 servers"); // already written for display
    expect(translate(dict, "k", { n: "1.000" })).toBe("1.000 servers"); // a thousand, in a language that writes it so
    expect(translate(dict, "k", { n: "1" })).toBe("1 server");
    expect(translate(dict, "c", { count: 1 })).toBe("one of 1");
    expect(translate(dict, "k")).toBe("{n} servers");
    // the forms are the language's own: Polish has three, Japanese one
    const pl = { k: { one: "{n} serwer", few: "{n} serwery", many: "{n} serwerów", other: "{n} serwera" } };
    expect([1, 3, 5].map((n) => translate(pl, "k", { n }, { lang: "pl" }))).toEqual(["1 serwer", "3 serwery", "5 serwerów"]);
    expect(translate({ k: { other: "{n} 台" } }, "k", { n: 1 }, { lang: "ja" })).toBe("1 台");
  });

  it("a group of texts is not a text, even when one of them is called other", () => {
    expect(translate({ reason: { other: "Other", disk: "Disk" } }, "reason")).toBe("reason");
    expect(translate({ reason: { other: "Other", disk: "Disk" } }, "reason.other")).toBe("Other");
  });

  it("labels volume backups honestly (not a point-in-time snapshot, may be inconsistent)", () => {
    // Guards the RB-05 honesty copy: a volume backup tars a RUNNING volume (not a snapshot), so the UI must
    // not imply a transaction-consistent DB backup. These keys must exist and carry the caveat.
    expect(translate(en, "apps.volBackupsWarn")).toMatch(/not a point-in-time snapshot|may be inconsistent/i);
    expect(translate(en, "apps.volBackupsWarn")).toMatch(/database/i);
    expect(translate(en, "apps.volBackupsDesc")).toMatch(/not a point-in-time snapshot|file-level/i);
    // The restore confirm is the volume-specific copy, not the "overwrites the current database" one.
    expect(translate(en, "apps.volRestoreConfirm")).toMatch(/this volume/i);
    expect(translate(en, "apps.volRestoreConfirm")).not.toMatch(/the current database/i);
  });
});

describe("English texts that count something", () => {
  it("no text writes both forms at once (\"server(s)\"): it has plural forms, or a wording that needs none", () => {
    // The backup, database and monitor screens are moved in their own change.
    const later = new Set(["backups", "objectBackups", "monitors", "databases", "restoreTests", "backupHealth"]);
    const bad: string[] = [];
    const walk = (v: unknown, at: string) => {
      if (typeof v === "string") {
        // "Timeout (s)" is a unit (seconds), not a plural.
        if (/[a-z]\(s\)/i.test(v) && !/https?\(s\)/i.test(v)) bad.push(at);
      } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, at ? `${at}.${k}` : k);
    };
    for (const [ns, texts] of Object.entries(en)) if (!later.has(ns)) walk(texts, ns);
    expect(bad).toEqual([]);
  });
});
