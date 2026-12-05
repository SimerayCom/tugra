import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";

const opts: Array<{ since: string }> = [];
vi.mock("../hooks/useContainerLogStream", () => ({
  useContainerLogStream: (_b: string, o: { since: string }) => {
    opts.push(o);
    return { lines: [], connected: true, ended: false };
  },
}));

import { LiveLogsCard } from "./live-logs-card";

afterEach(() => {
  cleanup();
  opts.length = 0;
});
const show = (ui: React.ReactNode) => render(<I18nProvider>{ui}</I18nProvider>);

describe("LiveLogsCard — time range and download", () => {
  it("an app opens on 'since last deploy' and downloads the whole log for it through the streaming route", () => {
    show(<LiveLogsCard basePath="/apps/a1" sinceDeploy container="tugra_a1-web-1" />);
    expect(opts.at(-1)?.since).toBe("deploy");
    expect(screen.getByRole("option", { name: "Since last deploy" })).toBeTruthy();
    const link = screen.getByTestId("logs-download") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/api/v1/apps/a1/logs/download?container=tugra_a1-web-1&since=deploy");
    expect(link.hasAttribute("download")).toBe(true);
    expect(link.getAttribute("href")).not.toContain("tail"); // no line cap
  });

  it("a database or host container opens on everything and has no deploy range", () => {
    show(<LiveLogsCard basePath="/databases/d1" />);
    expect(opts.at(-1)?.since).toBe("all");
    expect(screen.queryByRole("option", { name: "Since last deploy" })).toBeNull();
    expect((screen.getByTestId("logs-download") as HTMLAnchorElement).getAttribute("href")).toBe("/api/v1/databases/d1/logs/download?since=all");
  });
});
