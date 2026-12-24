import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { ServerView } from "../lib/types";
import { useBulkScan } from "./scan-bulk";
import { ScanProgress } from "./scan-progress";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const servers = [{ id: "a", name: "edge-a" }, { id: "b", name: "edge-b" }] as unknown as ServerView[];

function Harness() {
  const scan = useBulkScan();
  return (
    <>
      <button type="button" onClick={() => void scan.run(servers)}>go</button>
      {scan.report && <ScanProgress report={scan.report} onClose={scan.clear} />}
    </>
  );
}

describe("bulk scan progress", () => {
  it("shows each server's outcome and stays until closed", async () => {
    vi.spyOn(api, "runServerScan").mockImplementation((id: string) => (id === "a" ? Promise.resolve({} as never) : Promise.reject(new Error("agent offline"))));
    render(<I18nProvider><Harness /></I18nProvider>);
    fireEvent.click(screen.getByText("go"));
    expect(await screen.findByText("Finished: 2 of 2")).toBeTruthy();
    expect(screen.getByText("Scanned")).toBeTruthy();
    expect(screen.getByText("agent offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("progress-run")).toBeNull();
  });
});
