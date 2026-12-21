import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { ConfirmProvider } from "./confirm";
import { ExtraPortsCard } from "./extra-ports-card";
import { api } from "../lib/api";

afterEach(cleanup);

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.restoreAllMocks();
});

const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ConfirmProvider>{ui}</ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

const saveBtn = () => screen.getByRole("button", { name: "Save" });
const host = (i = 0) => screen.getAllByLabelText("Host")[i] as HTMLInputElement;
const container = (i = 0) => screen.getAllByLabelText("Container")[i] as HTMLInputElement;

describe("ExtraPortsCard", () => {
  it("shows an empty line and keeps Save disabled when there are no ports", () => {
    wrap(<ExtraPortsCard id="a1" ports={[]} />);
    expect(screen.getByText(/no extra ports/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add port" })).toBeTruthy();
    expect(saveBtn()).toHaveProperty("disabled", true); // pristine
  });

  it("blocks Save on a half-filled row instead of silently dropping it", () => {
    wrap(<ExtraPortsCard id="a1" ports={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add port" }));
    fireEvent.change(host(), { target: { value: "8080" } }); // container left blank
    expect(screen.getByRole("alert")).toHaveTextContent(/enter both/i);
    expect(saveBtn()).toHaveProperty("disabled", true);
  });

  it("rejects out-of-range and non-integer ports", () => {
    wrap(<ExtraPortsCard id="a1" ports={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add port" }));
    fireEvent.change(host(), { target: { value: "70000" } });
    fireEvent.change(container(), { target: { value: "80" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/65535/);
    expect(saveBtn()).toHaveProperty("disabled", true);
    fireEvent.change(host(), { target: { value: "12.5" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/whole number/i);
    expect(saveBtn()).toHaveProperty("disabled", true);
  });

  it("flags a duplicate host port + protocol and blocks Save", () => {
    wrap(<ExtraPortsCard id="a1" ports={[{ hostPort: 8080, containerPort: 80, protocol: "tcp" }]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add port" }));
    fireEvent.change(host(1), { target: { value: "8080" } });
    fireEvent.change(container(1), { target: { value: "90" } });
    // Both colliding rows are flagged.
    const alerts = screen.getAllByRole("alert");
    expect(alerts.some((a) => /already mapped/i.test(a.textContent ?? ""))).toBe(true);
    expect(saveBtn()).toHaveProperty("disabled", true);
  });

  it("saves only the complete rows and drops a blank one without error", async () => {
    const set = vi.spyOn(api, "setAppExtraPorts").mockResolvedValue({ ok: true });
    wrap(<ExtraPortsCard id="a1" ports={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add port" }));
    fireEvent.change(host(), { target: { value: "8080" } });
    fireEvent.change(container(), { target: { value: "80" } });
    fireEvent.click(screen.getByRole("button", { name: "Add port" })); // a trailing blank row
    expect(screen.queryByRole("alert")).toBeNull(); // blank row is not an error
    expect(saveBtn()).toHaveProperty("disabled", false);
    fireEvent.click(saveBtn());
    // a row added in the panel starts as "This server only" (T004; the API's own default stays every address)
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", [{ hostPort: 8080, containerPort: 80, protocol: "tcp", bind: "loopback" }]));
  });

  it("a new row published on every address only when its owner unticks \"This server only\"", async () => {
    const set = vi.spyOn(api, "setAppExtraPorts").mockResolvedValue({ ok: true });
    wrap(<ExtraPortsCard id="a1" ports={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add port" }));
    fireEvent.change(host(), { target: { value: "8080" } });
    fireEvent.change(container(), { target: { value: "80" } });
    const local = screen.getAllByLabelText("This server only")[0] as HTMLInputElement;
    expect(local.checked).toBe(true);
    fireEvent.click(local);
    fireEvent.click(saveBtn());
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", [{ hostPort: 8080, containerPort: 80, protocol: "tcp" }]));
  });

  it("a saved public port stays public (loading the card never changes an existing row)", () => {
    wrap(<ExtraPortsCard id="a1" ports={[{ hostPort: 8080, containerPort: 80, protocol: "tcp" }]} />);
    expect((screen.getAllByLabelText("This server only")[0] as HTMLInputElement).checked).toBe(false);
    expect(saveBtn()).toHaveProperty("disabled", true);
  });

  it("enables Save only once the set actually changes", () => {
    wrap(<ExtraPortsCard id="a1" ports={[{ hostPort: 8080, containerPort: 80, protocol: "tcp" }]} />);
    expect(saveBtn()).toHaveProperty("disabled", true); // loaded, unchanged
    fireEvent.change(container(), { target: { value: "81" } });
    expect(saveBtn()).toHaveProperty("disabled", false);
  });

  it("confirms before removing a row that mirrors saved config", async () => {
    wrap(<ExtraPortsCard id="a1" ports={[{ hostPort: 8080, containerPort: 80, protocol: "tcp" }]} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    // A confirm dialog appears rather than an immediate removal.
    await screen.findByText(/stops being published/i);
    expect(host()).toBeTruthy(); // row still there until confirmed
  });

  it("publishes a row on 127.0.0.1 when marked This server only, and warns while any row is public", async () => {
    const set = vi.spyOn(api, "setAppExtraPorts").mockResolvedValue({ ok: true });
    wrap(<ExtraPortsCard id="a1" ports={[{ hostPort: 9000, containerPort: 9000, protocol: "tcp" }]} />);
    expect(screen.getByRole("note")).toHaveTextContent(/open to the internet/i);
    fireEvent.click(screen.getByLabelText("This server only"));
    expect(screen.queryByRole("note")).toBeNull();
    expect(saveBtn()).toHaveProperty("disabled", false); // the binding is a change
    fireEvent.click(saveBtn());
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", [{ hostPort: 9000, containerPort: 9000, protocol: "tcp", bind: "loopback" }]));
  });

  it("reads a stored loopback port back as This server only (pristine, no warning)", () => {
    wrap(<ExtraPortsCard id="a1" ports={[{ hostPort: 9000, containerPort: 9000, protocol: "tcp", bind: "loopback" }]} />);
    expect((screen.getByLabelText("This server only") as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole("note")).toBeNull();
    expect(saveBtn()).toHaveProperty("disabled", true);
  });

  it("publishes a range on one host address, and no public warning for a port bound to an address", async () => {
    const set = vi.spyOn(api, "setAppExtraPorts").mockResolvedValue({ ok: true });
    wrap(<ExtraPortsCard id="a1" ports={[{ hostPort: 7000, containerPort: 7000, protocol: "udp" }]} />);
    fireEvent.change(screen.getByLabelText("To host port (range)"), { target: { value: "7009" } });
    fireEvent.change(screen.getByLabelText("Host address (optional)"), { target: { value: " 100.64.0.7 " } });
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.click(saveBtn());
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", [{ hostPort: 7000, hostPortEnd: 7009, containerPort: 7000, protocol: "udp", hostIp: "100.64.0.7" }]));
  });

  it("refuses a bad address, a range that ends before it starts, and ranges that overlap", () => {
    wrap(<ExtraPortsCard id="a1" ports={[{ hostPort: 7000, containerPort: 7000, protocol: "tcp" }, { hostPort: 7005, containerPort: 80, protocol: "tcp" }]} />);
    fireEvent.change(screen.getAllByLabelText("Host address (optional)")[0], { target: { value: "0.0.0.0" } });
    expect(screen.getByText(/Enter an IPv4 or IPv6 address/)).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText("Host address (optional)")[0], { target: { value: "" } });
    fireEvent.change(screen.getAllByLabelText("To host port (range)")[0], { target: { value: "6990" } });
    expect(screen.getByText(/The range must end after the first port/)).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText("To host port (range)")[0], { target: { value: "7010" } });
    expect(screen.getAllByText(/Host port 7005 is already mapped for TCP/).length).toBeGreaterThan(0);
    expect(saveBtn()).toHaveProperty("disabled", true);
  });

  it("reads a stored range and address back unchanged (pristine)", () => {
    wrap(<ExtraPortsCard id="a1" ports={[{ hostPort: 7000, hostPortEnd: 7009, containerPort: 7000, protocol: "tcp", hostIp: "fd00::7" }]} />);
    expect((screen.getByLabelText("To host port (range)") as HTMLInputElement).value).toBe("7009");
    expect((screen.getByLabelText("Host address (optional)") as HTMLInputElement).value).toBe("fd00::7");
    expect(saveBtn()).toHaveProperty("disabled", true);
  });
});
