import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import React from "react";
import type { TakeoverCoolifySideView, TakeoverStatus } from "@tugra/shared";
import { I18nProvider } from "../../i18n/provider";
import { CoolifySide } from "./coolify-side";

afterEach(cleanup);

const side = (o: Partial<TakeoverCoolifySideView> = {}): TakeoverCoolifySideView => ({ guard: "off", api: "none", switchedOff: [], notSwitched: [], blockedStarts: [], pinned: 0, blockers: [], warnings: [], ...o });
const mount = (s: TakeoverCoolifySideView, status: TakeoverStatus) =>
  render(
    <I18nProvider>
      <CoolifySide side={s} status={status} />
    </I18nProvider>,
  );

describe("CoolifySide", () => {
  it("names what blocks the switch in plain words, with the container's name and no code", () => {
    mount(side({ blockers: [{ name: "shop-pr-12", reason: "preview" }, { name: "billing", reason: "db_backup_missing" }] }), "TESTING");
    const box = screen.getByTestId("coolify-side-blockers");
    expect(box.textContent).toContain("shop-pr-12");
    expect(box.textContent).toContain("preview deployment");
    expect(box.textContent).toContain("Turn on a backup for billing in Tugra first");
    expect(box.textContent).not.toMatch(/db_backup_missing|preview\b.*_|\{name\}/);
  });
  it("an unreadable box says which part failed and why, and keeps the advice to try again; an older row without a reason still reads well", () => {
    mount(side({ blockers: [{ name: "inspect: Error response from daemon: permission denied", reason: "unreadable" }] }), "TESTING");
    const box = screen.getByTestId("coolify-side-blockers").textContent ?? "";
    expect(box).toContain("could not be read in full (inspect: Error response from daemon: permission denied)");
    expect(box).toContain("Try again in a minute");
    cleanup();
    mount(side({ blockers: [{ name: "", reason: "unreadable" }] }), "TESTING");
    const old = screen.getByTestId("coolify-side-blockers").textContent ?? "";
    expect(old).toContain("could not be read in full, so nothing can be said to be safe");
    expect(old).not.toContain("(-)");
  });
  it("after the switch says what was switched off in Coolify and what stays on, and that the guard stands", () => {
    mount(side({ guard: "on", api: "partial", switchedOff: [{ name: "web", what: "auto_deploy" }], notSwitched: [{ name: "pg", what: "backup" }], pinned: 2, blockedStarts: [{ name: "webuuid-20261127T101010", at: "2026-11-27T10:10:10Z" }] }), "SWAPPED");
    const all = screen.getByTestId("coolify-side").textContent ?? "";
    expect(all).toContain("Auto-deploy on git push: web");
    expect(all).toContain("Still on in Coolify (turn it off there):");
    expect(all).toContain("Scheduled backup: pg");
    expect(all).toContain("stops any Coolify copy of a moved app");
    expect(all).toContain("webuuid-20261127T101010");
    expect(all).toContain("never delete a moved app with \"Delete volumes\" ticked");
    expect(all).not.toMatch(/auto_deploy|partial|\{count\}/);
  });
  it("says how many images are kept on the server, and says nothing for a record from before image pins", () => {
    mount(side({ guard: "on", imagesPinned: 3 }), "SWAPPED");
    const all = screen.getByTestId("coolify-side").textContent ?? "";
    expect(all).toContain("3 images are kept on the server");
    expect(all).not.toMatch(/\{count\}|imagesPinned/);
    cleanup();
    mount(side({ guard: "on" }), "SWAPPED");
    expect(screen.getByTestId("coolify-side").textContent ?? "").not.toContain("images are kept");
  });
  it("without a token that may change settings it says to turn them off in Coolify by hand", () => {
    mount(side({ guard: "on", api: "no_token" }), "SWAPPED");
    expect(screen.getByTestId("coolify-side-api").textContent).toContain("Turn them off in Coolify for the moved apps");
  });
  it("after a give-back, a setting that could not be turned back on is said to be turned on in Coolify", () => {
    mount(side({ api: "done", switchedOff: [{ name: "web", what: "auto_deploy" }] }), "GIVEN_BACK");
    expect(screen.getByTestId("coolify-side-api").textContent).toContain("turn it back on there");
  });
  it("names what Tugra could not see, and what the give-back could not start again, in plain words", () => {
    mount(side({ warnings: [{ name: "main", reason: "clients_unread" }, { name: "web", reason: "tested_alongside" }], gone: ["queue-worker"] }), "FAILED");
    const all = screen.getByTestId("coolify-side").textContent ?? "";
    expect(all).toContain("could not read who is connected to database main");
    expect(all).toContain("web is tested next to Coolify's copy until the switch");
    expect(screen.getByTestId("coolify-side-gone").textContent).toContain("Coolify's container of queue-worker is gone");
    expect(all).not.toMatch(/clients_unread|tested_alongside|\{name\}/);
  });
  it("says nothing before anything was found or done", () => {
    const { container } = mount(side(), "PLANNED");
    expect(container.textContent).toBe("");
  });
});
