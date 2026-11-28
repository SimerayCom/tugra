import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../i18n/provider";
import { api } from "../../lib/api";
import { mkRun } from "./test-fixtures";

vi.mock("../toast", () => ({ useToast: () => vi.fn() }));

import { RunSettingsCard, showRunSettings } from "./run-settings-card";

const show = (run = mkRun({ status: "RUNNING", sessionId: "sess1", opId: "op1", sourceKind: "coolify" })) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><RunSettingsCard run={run} /></I18nProvider>
    </QueryClientProvider>,
  );

afterEach(() => { vi.restoreAllMocks(); cleanup(); });
beforeEach(() => {
  vi.spyOn(api, "getMigrationRunSecretsConsent").mockResolvedValue({ applies: false, standing: false, classes: [], sessionId: null, serverId: null });
});

describe("the source's settings on the run page", () => {
  it("shows once the import made its apps, on a real Coolify run whose session still reads", () => {
    const base = { sessionId: "s1", opId: "op1", dryRun: false, sourceKind: "coolify" as const, status: "WAITING" as const };
    expect(showRunSettings(base)).toBe(true);
    expect(showRunSettings({ ...base, opId: null })).toBe(false);
    expect(showRunSettings({ ...base, dryRun: true })).toBe(false);
    expect(showRunSettings({ ...base, sessionId: null })).toBe(false);
    expect(showRunSettings({ ...base, sourceKind: "dokploy" })).toBe(false);
    expect(showRunSettings({ ...base, status: "ABORTED" })).toBe(false);
  });

  it("reads the settings with the run's own session and import, so tasks carried here are held until the switch too", async () => {
    const preview = vi.spyOn(api, "importSettingsPreview").mockResolvedValue({ supported: true, sections: [{ section: "backups", available: true, entries: [{ id: "backup:db1:b1", section: "backups", name: "web-db", selectable: true, defaultSelected: true, notes: [{ level: "info", code: "held_until_switch" }], detail: { schedule: "0 0 * * *", storage: "offsite" } }] }] });
    show();
    expect(await screen.findByText("Database backups")).toBeTruthy();
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "sess1", opId: "op1", sourceKind: "coolify" }));
    expect(screen.getByText("Backs up 0 0 * * * to offsite")).toBeTruthy();
    expect(screen.getByTestId("run-settings").textContent).toMatch(/stay off until the switch/);
  });
});
