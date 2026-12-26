import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../i18n/provider";
import { api } from "../../lib/api";
import type { Attention, AttentionItem, AttentionKind, AttentionSeverity } from "../../lib/types";
import { AttentionCard } from "./attention-card";

const item = (kind: AttentionKind, id: string, o: Partial<AttentionItem> = {}): AttentionItem => ({ key: `${kind}:${id}`, kind, id, name: id, since: null, canAct: true, ...o });
const row = (severity: AttentionSeverity, ...items: AttentionItem[]) => ({ kind: items[0].kind, severity, total: items.length, items });
const none: Attention = { rows: [], counts: { down: 0, failed: 0, at_risk: 0, heads_up: 0 }, snoozed: [], unread: [] };

const show = (a: Partial<Attention>) => {
  vi.spyOn(api, "getAttention").mockResolvedValue({ ...none, ...a });
  return mount();
};
const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><AttentionCard teamId="t1" /></I18nProvider>
    </QueryClientProvider>,
  );
const lineOf = async (name: string) => (await screen.findByText(name)).closest("li") as HTMLElement;

describe("AttentionCard", () => {
  beforeEach(() => {
    vi.spyOn(api, "snoozeAttention").mockResolvedValue({ ok: true });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("asks for the picked team and says when all is well, with the time it was checked", async () => {
    show({});
    expect(await screen.findByText("Nothing needs attention. Checked just now.")).toBeTruthy();
    expect(api.getAttention).toHaveBeenCalledWith("t1");
  });

  it("a line has its severity in words, a sentence, its age and one action", async () => {
    show({ rows: [row("failed", item("deploy_failed", "api-gateway", { ref: "d1", since: new Date(Date.now() - 3 * 3_600_000).toISOString() }))], counts: { ...none.counts, failed: 1 } });
    const li = await lineOf("api-gateway");
    expect(within(li).getByText("Failed")).toBeTruthy();
    expect(li.textContent).toContain("The last deployment failed. · 3h ago");
    expect(within(li).getByRole("link", { name: "See why" }).getAttribute("href")).toBe("/apps/api-gateway/deployments/d1");
    expect(screen.getByText("1 failed")).toBeTruthy();
  });

  it("without the right to act there is no action, and the name still leads there", async () => {
    show({ rows: [row("at_risk", item("no_backup_schedule", "analytics", { canAct: false }))] });
    const li = await lineOf("analytics");
    expect(within(li).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([["analytics", "/databases/analytics?tab=backups"]]);
  });

  it("like problems are one line that opens to each of them", async () => {
    show({ rows: [row("at_risk", ...["a", "b", "c", "d"].map((id) => item("no_backup_schedule", id)))] });
    const li = await lineOf("4 databases have no backup schedule");
    expect(screen.queryByText("a")).toBeNull();
    fireEvent.click(within(li).getByRole("button", { name: /^Show all 4/ }));
    expect(within(li).getAllByRole("link", { name: "Set schedule" })).toHaveLength(4);
    fireEvent.click(within(li).getByRole("button", { name: /^Hide/ }));
    expect(screen.queryByText("a")).toBeNull();
  });

  it("an opened group holds every one of them", async () => {
    show({ rows: [row("at_risk", ...Array.from({ length: 70 }, (_, i) => item("no_backup_schedule", `db-${i}`)))] });
    const li = await lineOf("70 databases have no backup schedule");
    fireEvent.click(within(li).getByRole("button", { name: /^Show all 70/ }));
    expect(within(li).getAllByRole("link", { name: "Set schedule" })).toHaveLength(70);
  });

  it("the hub's own warning is told in its words", async () => {
    show({ rows: [row("at_risk", item("hub_health", "restarts", { name: "", warning: { code: "restarts", value: 4, limit: 3 } }))] });
    const li = await lineOf("Hub");
    expect(li.textContent).toContain("The hub stopped unexpectedly 4 times in the last 24 hours");
    expect(within(li).getByRole("link", { name: "Open hub health" }).getAttribute("href")).toBe("/settings?tab=instance&section=general#hub-health");
  });

  it("puts one line off, or a whole group", async () => {
    show({ rows: [row("down", item("server_offline", "fra-2")), row("at_risk", ...["a", "b", "c"].map((id) => item("backup_overdue", id)))] });
    await lineOf("fra-2");
    fireEvent.click(screen.getByRole("button", { name: "Options for fra-2" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Snooze for 1 day" }));
    await waitFor(() => expect(api.snoozeAttention).toHaveBeenCalledWith({ keys: ["server_offline:fra-2"], days: 1 }));
    await waitFor(() => expect(api.getAttention).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Options for The backup of 3 databases is overdue" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Snooze for 7 days" }));
    await waitFor(() => expect(api.snoozeAttention).toHaveBeenLastCalledWith({ keys: ["backup_overdue:a", "backup_overdue:b", "backup_overdue:c"], days: 7 }));
  });

  it("what is put off stays within reach and can be brought back", async () => {
    show({ snoozed: [item("server_offline", "fra-2", { until: "2026-12-30T10:00:00.000Z" })] });
    fireEvent.click(await screen.findByRole("button", { name: "Snoozed (1)" }));
    const li = await lineOf("fra-2");
    expect(li.textContent).toContain("Until ");
    fireEvent.click(within(li).getByRole("button", { name: "Show again" }));
    await waitFor(() => expect(api.snoozeAttention).toHaveBeenCalledWith({ keys: ["server_offline:fra-2"], days: 0 }));
  });

  it("a source that could not be read is a line of its own and never counts as all well", async () => {
    show({ unread: ["backups"] });
    const li = await lineOf("Backups could not be checked");
    expect(within(li).getByText("Could not check")).toBeTruthy();
    expect(screen.queryByText(/^Nothing needs attention/)).toBeNull();
    expect(screen.getByText(/^Nothing else needs attention/)).toBeTruthy();
  });

  it("shows six rows until asked for all", async () => {
    show({ rows: Array.from({ length: 4 }, (_, i) => [row("down", item("server_offline", `s${i}`)), row("failed", item("deploy_failed", `a${i}`))]).flat() });
    await lineOf("s0");
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Show all (8)" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(8);
  });

  it("says so when the list itself cannot be read, and tries again", async () => {
    const spy = vi.spyOn(api, "getAttention").mockRejectedValue(new Error("down"));
    mount();
    expect((await screen.findByRole("alert")).textContent).toBe("The list of what needs attention could not be read.");
    spy.mockResolvedValue(none);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/^Nothing needs attention/)).toBeTruthy();
  });
});
