import { describe, it, expect } from "vitest";
import en from "../i18n/locales/en";
import { translate } from "../i18n/translate";
import { roleLabel, statusLabel } from "./status";

const t = (key: string) => translate(en, key);

describe("codes of the hub in words", () => {
  it("a status has a word: servers, apps, deployments and sent notifications", () => {
    for (const s of ["ONLINE", "OFFLINE", "QUEUED", "RUNNING", "SUCCESS", "FAILED", "CANCELLED", "PENDING", "SENT", "DEAD"]) expect(statusLabel(t, s), s).not.toBe(s);
  });
  it("a role has one too", () => {
    expect(["OWNER", "ADMIN", "VIEWER"].map((r) => roleLabel(t, r))).toEqual(["Owner", "Admin", "Viewer"]);
  });
  it("a code without a word stays as it is", () => {
    expect(statusLabel(t, "SOMETHING_NEW")).toBe("SOMETHING_NEW");
    expect(roleLabel(t, "GUEST")).toBe("GUEST");
  });
  it("every state of an import and of its items has a word", () => {
    for (const s of ["RUNNING", "SUCCEEDED", "PARTIAL", "FAILED", "CANCELLED"]) expect(t(`import.opState.${s}`)).not.toContain("import.");
    for (const s of ["PENDING", "RUNNING", "DONE", "FAILED", "SKIPPED", "ROLLED_BACK", "FAILED_VERIFY", "AWAITING_CUTOVER", "CANCELLED"]) expect(t(`import.task.${s}`)).not.toContain("import.");
  });
});
