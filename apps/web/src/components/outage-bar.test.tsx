import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { useState } from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { Monitor } from "../lib/types";
import { EscalationSteps, stepInput, type StepDraft } from "./escalation-steps";
import { OutageBadge, OutageBar } from "./outage-bar";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const show = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient()}><I18nProvider>{ui}</I18nProvider></QueryClientProvider>);
const outage = (o: object = {}) => ({ startedAt: "2026-12-28T10:00:00Z", acknowledgedAt: null, acknowledgedBy: null, escalated: 0, ...o });
const mon = (o: object = {}) => ({ id: "m1", name: "site", status: "DOWN", canWrite: true, escalation: [], outage: outage(), silence: null, ...o }) as unknown as Monitor;

describe("what happens to a monitor's alerts", () => {
  it("an outage nobody has taken has one button; pressing it takes the outage", async () => {
    const take = vi.spyOn(api, "acknowledgeMonitor").mockResolvedValue(mon());
    show(<OutageBar monitor={mon({ escalation: [{ channelId: "c", afterMin: 5 }] })} />);
    expect(screen.getByText(/Nobody has taken this outage yet\. If it stays that way/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "I am on it" }));
    await waitFor(() => expect(take).toHaveBeenCalledWith("m1"));
  });

  it("says who has it, and lets a reader only look", () => {
    show(<OutageBar monitor={mon({ canWrite: false, outage: outage({ acknowledgedAt: "2026-12-28T10:05:00Z", acknowledgedBy: "ayse@example.com" }) })} />);
    expect(screen.getByText(/ayse@example\.com has been on it since/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("an outage during maintenance is not hidden: it is shown with the reason no alert came", () => {
    show(<OutageBar monitor={mon({ silence: { until: "2026-12-28T12:00:00Z", title: "Upgrade" } })} />);
    expect(screen.getByText(/Down since/)).toBeInTheDocument();
    expect(screen.getByText(/Alerts wait until .*: Upgrade\./)).toBeInTheDocument();
  });

  it("a healthy monitor, and one of an older hub, show nothing", () => {
    const { container } = show(<><OutageBar monitor={mon({ status: "UP", outage: null })} /><OutageBar monitor={mon({ outage: undefined, silence: undefined })} /><OutageBadge monitor={mon({ outage: undefined, silence: undefined })} /></>);
    expect(container.textContent).toBe("");
  });
});

describe("who is told later", () => {
  it("adds a step with a channel that is still free, later than the one before", () => {
    let now: StepDraft[] = [];
    function Form() {
      const [v, set] = useState<StepDraft[]>([]);
      now = v;
      return <EscalationSteps channels={[{ id: "a", name: "Team" }, { id: "b", name: "Lead" }]} value={v} onChange={set} />;
    }
    show(<Form />);
    fireEvent.click(screen.getByRole("button", { name: "Add a step" }));
    fireEvent.click(screen.getByRole("button", { name: "Add a step" }));
    expect(stepInput(now)).toEqual([{ channelId: "a", afterMin: 15 }, { channelId: "b", afterMin: 30 }]);
    expect(screen.queryByRole("button", { name: "Add a step" })).toBeNull(); // no channel left
  });
  it("sends whole minutes within the limits, whatever was typed", () => expect(stepInput([{ channelId: "a", after: "" }, { channelId: "b", after: "99999999" }]).map((s) => s.afterMin)).toEqual([1, 10080]));
});
