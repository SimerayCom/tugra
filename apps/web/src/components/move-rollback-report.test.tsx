import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { MoveRollbackReport } from "./move-rollback-report";
import apps from "../i18n/locales/en/apps.json";
import { ROLLBACK_REMAINING_KINDS } from "@tugra/shared";

afterEach(cleanup);

const report = {
  remaining: [{ kind: "container", server: "beta", name: "tugra_x" }],
  steps: [
    { code: "app_not_restarted" as const, server: "alpha", name: "blog", command: "" },
    { code: "container" as const, server: "beta", name: "tugra_x", command: "docker rm -f tugra_x" },
    { code: "snapshot" as const, server: "beta", name: "tugra_restore_rb_m_0", command: "docker volume rm tugra_restore_rb_m_0" },
  ],
};
const show = (phase: string) => render(<I18nProvider><MoveRollbackReport report={report} phase={phase} /></I18nProvider>);

describe("MoveRollbackReport", () => {
  it("lists every leftover as a numbered step with its server and the command to run, in the order the hub sent", () => {
    show("FAILED");
    const steps = screen.getAllByRole("listitem");
    expect(steps).toHaveLength(3);
    expect(steps[0].textContent).toBe("Start blog again on alpha: open the app and press Start, or deploy it.");
    expect(steps[1].textContent).toContain("On beta, remove the leftover container tugra_x:");
    expect(steps[1].textContent).toContain("docker rm -f tugra_x");
    expect(steps[2].textContent).toContain("only intact copy");
  });

  it("says plainly whether the move failed or only left leftovers on the new server", () => {
    show("FAILED");
    expect(screen.getByText(/could not be fully undone/)).toBeTruthy();
    cleanup();
    show("ROLLED_BACK");
    expect(screen.getByText(/The app is back where it was/)).toBeTruthy();
  });

  it("every kind of leftover the hub can name has its step text in the locale", () => {
    for (const k of ROLLBACK_REMAINING_KINDS) expect((apps as unknown as Record<string, string>)[`moveRollbackStep_${k}`], k).toBeTruthy();
  });
});
