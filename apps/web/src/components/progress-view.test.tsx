import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { estimateLeft, OpProgress, ProgressView, type ProgressData, type ProgressItem } from "./progress-view";

afterEach(cleanup);

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const done = (id: string, from: number, to: number): ProgressItem => ({ id, name: id, state: "done", startedAt: at(from), finishedAt: at(to) });
const data = (items: ProgressItem[], over: Partial<ProgressData> = {}): ProgressData => ({
  items,
  total: items.length,
  done: items.filter((i) => i.state === "done").length,
  failed: 0,
  startedAt: at(0),
  ...over,
});
const now = Date.parse(at(20));
const moving: ProgressItem[] = [
  done("a", 0, 10),
  done("b", 0, 20),
  { id: "c", name: "c", state: "running", startedAt: at(20) },
  { id: "d", name: "d", state: "running", startedAt: at(20) },
  { id: "e", name: "e", state: "pending" },
  { id: "f", name: "f", state: "pending" },
];

describe("estimateLeft", () => {
  it("uses the mean of the finished lines and the number running side by side", () => {
    // mean 15s; two waiting plus two just started = 60s of work, two at a time
    expect(estimateLeft(data(moving), now)).toBe(30);
  });

  it("says nothing before two lines have finished", () => {
    expect(estimateLeft(data([done("a", 0, 10), { id: "b", name: "b", state: "running", startedAt: at(10) }, { id: "c", name: "c", state: "pending" }]), now)).toBeNull();
  });

  it("says nothing for a halted or finished run", () => {
    expect(estimateLeft(data(moving, { haltedReason: "x" }), now)).toBeNull();
    expect(estimateLeft(data([...moving, { id: "g", name: "g", state: "halted" }], { staged: true }), now)).toBeNull();
    expect(estimateLeft(data(moving, { finishedAt: at(30) }), now)).toBeNull();
  });
});

describe("ProgressView", () => {
  const show = (d: ProgressData) => render(<I18nProvider><ProgressView data={d} /></I18nProvider>);

  it("announces the counts in one polite region that leaves the ticking times out", () => {
    show(data(moving, { startedAt: new Date(Date.now() - 5000).toISOString() }));
    const live = screen.getByRole("status");
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.textContent).toContain("2 of 6 done");
    expect(live.textContent).not.toMatch(/\d+s/);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("2");
  });

  it("keeps a line's log collapsed until opened", () => {
    show(data([{ id: "a", name: "edge", state: "running", log: "pulling image" }]));
    const summary = screen.getByText("Log of edge");
    expect((summary.closest("details") as HTMLDetailsElement).open).toBe(false);
    expect(screen.getByText("pulling image")).toBeTruthy();
  });

  it("shows one uncountable operation as a moving bar without a value", () => {
    render(<I18nProvider><OpProgress title="Backup running" /></I18nProvider>);
    const bar = screen.getByRole("progressbar", { name: "Backup running" });
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
  });

  it("names the step of an operation done in order, without a guess at the time left", () => {
    render(<I18nProvider><ProgressView steps data={data(moving, { startedAt: at(0) })} /></I18nProvider>);
    expect(screen.getByRole("status").textContent).toBe("Step 3 of 6");
    expect(screen.queryByTestId("progress-left")).toBeNull();
  });

  it("reads a run without an end time as finished, with no duration", () => {
    show(data([{ id: "a", name: "a", state: "done" }, { id: "b", name: "b", state: "halted" }], { over: true, startedAt: at(0), done: 1 }));
    expect(screen.getByRole("status").textContent).toBe("Finished: 1 of 2");
    expect(screen.getByTestId("progress-run").textContent).not.toMatch(/\d+m \d+s/);
  });
});
