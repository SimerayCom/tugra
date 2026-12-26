import { describe, it, expect } from "vitest";
import type { ProjectMoveDnsStep } from "@tugra/shared";
import { MOVE_CERT_REASONS, MOVE_CERT_STATES, MOVE_DNS_OUTCOMES, MOVE_DNS_REASONS, MOVE_TEMP_VERDICTS } from "@tugra/shared";
import en from "../i18n/locales/en";
import { copyText, recordLine, stepNeedsAction, ttlLabel } from "./move-dns";

const rec = (over = {}) => ({ type: "A" as const, name: "app.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null, ...over });
const step = (over: Partial<ProjectMoveDnsStep> = {}): ProjectMoveDnsStep => ({ hostname: "app.example.com", targetIp: "5.6.7.8", repointed: false, ...over });

describe("move DNS list", () => {
  it("a line is type, name, old value and new value", () => {
    expect(recordLine(rec(), "remove")).toBe("A app.example.com 1.2.3.4 -> 5.6.7.8");
    expect(recordLine(rec({ type: "AAAA", oldValue: "2001:db8::1", newValue: null }), "remove")).toBe("AAAA app.example.com 2001:db8::1 -> remove");
    expect(recordLine(rec({ oldValue: null }), "remove")).toBe("A app.example.com - -> 5.6.7.8");
  });

  it("only names that need action are copied, every record of them", () => {
    const steps = [
      step({ hostname: "a.example.com", outcome: "manual", records: [rec({ name: "a.example.com" }), rec({ name: "a.example.com", type: "AAAA", oldValue: "2001:db8::1", newValue: null })] }),
      step({ hostname: "b.example.com", outcome: "repointed", repointed: true, records: [rec({ name: "b.example.com" })] }),
      step({ hostname: "c.example.com", outcome: "points_at_target", records: [rec({ name: "c.example.com", oldValue: "5.6.7.8", newValue: "1.2.3.4" })] }),
    ];
    expect(copyText(steps, "remove")).toBe(["A a.example.com 1.2.3.4 -> 5.6.7.8", "AAAA a.example.com 2001:db8::1 -> remove", "A c.example.com 5.6.7.8 -> 1.2.3.4"].join("\n"));
  });

  it("item 4: a name left for review has NOTHING to copy, even if it somehow carried records; a verified manual one does", () => {
    const steps = [
      step({ hostname: "r.example.com", outcome: "review", reason: "points_elsewhere", records: [rec({ name: "r.example.com", oldValue: "9.9.9.9" })] }),
      step({ hostname: "m.example.com", outcome: "manual", records: [rec({ name: "m.example.com" })] }),
    ];
    expect(copyText(steps, "remove")).toBe("A m.example.com 1.2.3.4 -> 5.6.7.8");
    expect(copyText([steps[0]], "remove")).toBe("");
    expect(stepNeedsAction(steps[0])).toBe(true);
  });

  it("what needs action: manual, failed, still-at-target; a legacy step only while it is not repointed", () => {
    expect(["manual", "failed", "points_at_target"].map((outcome) => stepNeedsAction(step({ outcome: outcome as never })))).toEqual([true, true, true]);
    expect(["repointed", "already_target", "repointed_back"].map((outcome) => stepNeedsAction(step({ outcome: outcome as never, repointed: true })))).toEqual([false, false, false]);
    expect(stepNeedsAction(step())).toBe(true);
    expect(stepNeedsAction(step({ repointed: true }))).toBe(false);
  });

  it("TTL: 1 is automatic", () => {
    expect([ttlLabel(1, "auto"), ttlLabel(300, "auto"), ttlLabel(null, "auto")]).toEqual(["auto", "300s", null]);
  });
});

describe("every shared code of the domain report has a line in the locale", () => {
  const d = (en as unknown as { projectMove: { dns: Record<string, Record<string, string>> } }).projectMove.dns;
  it.each([
    ["outcome", MOVE_DNS_OUTCOMES],
    ["reason", MOVE_DNS_REASONS],
    ["cert", MOVE_CERT_STATES],
    ["certReason", MOVE_CERT_REASONS],
    ["temp", MOVE_TEMP_VERDICTS],
  ] as const)("%s", (key, codes) => {
    for (const c of codes) expect(typeof d[key][c], `${key}.${c}`).toBe("string");
  });
});
