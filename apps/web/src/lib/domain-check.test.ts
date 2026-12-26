import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import domains from "../i18n/locales/en/domains.json";
import { domainCheckHref, fixFor, openAtFirst } from "./domain-check";
import type { DomainDiagnosis } from "./types";

/** The lists the hub answers from, read out of its source. */
const hub = readFileSync(path.resolve(__dirname, "../../../hub-api/src/dns/domain-diagnosis.ts"), "utf8");
const list = (name: string): string[] => {
  const body = new RegExp(`export const ${name} = \\[([^\\]]*)\\]`).exec(hub)?.[1] ?? "";
  return [...body.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]!);
};

const failing = (key: string, code: string, over: Partial<DomainDiagnosis> = {}): DomainDiagnosis => ({
  hostname: "a.example.com", hostnames: ["a.example.com"], checkedAt: "2026-12-26T20:00:00Z", result: "failed", failedStep: key, steps: [{ key, status: "failed", code, expected: [], found: [] }], special: null, sslMode: null, certificate: null, records: [], canRetryCertificate: false, nextAttemptAt: null, ...over,
});

describe("fixFor: one action for the step that failed", () => {
  it.each<[string, DomainDiagnosis, string]>([
    ["a missing record", failing("record", "no_record", { records: [{ type: "A", name: "a", content: "1.2.3.4" }] }), "copyRecord"],
    ["a closed port", failing("port443", "closed"), "checkAgain"],
    ["no route", failing("route", "no_route"), "openApp"],
    ["the Cloudflare lock", failing("route", "locked_to_cloudflare"), "openDomains"],
    ["an app that is down", failing("app", "app_down"), "openApp"],
    ["a certificate Tugra orders", failing("certificate", "not_issued", { canRetryCertificate: true }), "retryCertificate"],
    ["a certificate the owner uploaded", failing("certificate", "expired"), "addCertificate"],
    ["no certificate the proxy accepts", failing("certificate", "origin_certificate_needed", { canRetryCertificate: true, special: "origin_certificate" }), "addCertificate"],
    ["a strict proxy and a certificate Tugra orders", failing("certificate", "full_strict_mismatch", { canRetryCertificate: true, special: "full_strict" }), "retryCertificate"],
  ])("%s", (_name, d, fix) => expect(fixFor(d)).toBe(fix));
  it("nothing failed: look again", () => expect(fixFor(failing("record", "found", { failedStep: null }))).toBe("checkAgain"));
});

it("opens the first failed step, else the first that is not confirmed", () => {
  expect(openAtFirst(failing("app", "app_down"))).toBe("app");
  expect(openAtFirst({ ...failing("target", "behind_proxy"), failedStep: null, steps: [{ key: "record", status: "ok", code: "found", expected: [], found: [] }, { key: "target", status: "unknown", code: "behind_proxy", expected: [], found: [] }] })).toBe("target");
});

it("links to the check with the name in the address", () => expect(domainCheckHref("a1", "x.example.com")).toBe("/domains/a1?host=x.example.com"));

it("every step, state, code and special case the hub can answer has a text", () => {
  const c = domains.check as unknown as Record<string, Record<string, string>>;
  const [steps, statuses, specials, codes] = ["STEPS", "STATUSES", "SPECIALS", "CODES"].map((n) => list(`DIAGNOSIS_${n}`));
  expect([steps!.length, statuses!.length, specials!.length]).toEqual([8, 7, 4]);
  expect(codes!.length).toBeGreaterThan(20);
  const missing = [...steps!.filter((k) => !c.step![k]), ...statuses!.filter((k) => !c.status![k]), ...specials!.filter((k) => !c.special![k]), ...codes!.filter((k) => k !== "waiting" && !c.code![k])];
  expect(missing).toEqual([]);
});
