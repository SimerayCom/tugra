import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { DiagnosisStatus, DomainDiagnosis } from "../lib/types";
import { ToastProvider } from "./toast";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode; [k: string]: unknown }) => React.createElement("a", { href, ...rest }, children),
}));

import { CheckDomainLink, DomainCheck } from "./domain-check";

const KEYS = ["record", "target", "proxy", "port80", "port443", "route", "app", "certificate"];
const OK_CODES = ["found", "points_here", "no_proxy", "open", "open", "routed", "answers", "valid"];
const HOST = "app.example.com";

/** Everything passes up to `key`, which fails with `code`; the rest waits. Without a key everything passes. */
function diagnosis(key: string | null, code = "", over: Partial<DomainDiagnosis> = {}, values: { expected?: string[]; found?: string[] } = {}): DomainDiagnosis {
  const at = key ? KEYS.indexOf(key) : KEYS.length;
  const status = (i: number): DiagnosisStatus => (i < at ? "ok" : i === at ? "failed" : "waiting");
  return {
    hostname: HOST, hostnames: [HOST], checkedAt: "2026-12-26T20:00:00Z", result: key ? "failed" : "ok", failedStep: key,
    steps: KEYS.map((k, i) => ({ key: k, status: status(i), code: i < at ? OK_CODES[i]! : i === at ? code : "waiting", expected: i === at ? values.expected ?? [] : [], found: i === at ? values.found ?? [] : [] })),
    special: null, sslMode: null, certificate: null, records: [], canRetryCertificate: false, nextAttemptAt: null, ...over,
  };
}

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  push.mockClear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const show = (d: DomainDiagnosis | Error, app: { canWrite?: boolean; domain?: string | null } = {}) => {
  const spy = vi.spyOn(api, "diagnoseDomain");
  if (d instanceof Error) spy.mockRejectedValue(d);
  else spy.mockResolvedValue(d);
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ToastProvider>
          <DomainCheck app={{ id: "a1", domain: HOST, canWrite: true, ...app }} onHostname={vi.fn()} />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return spy;
};
const step = (n: number) => screen.getAllByRole("listitem")[n - 1]!;
const isOpen = (n: number) => within(step(n)).getByRole("button", { expanded: true });

describe("DomainCheck", () => {
  it("opens the first failed step with the expected and found value and one fix; later steps wait for it", async () => {
    show(diagnosis("target", "elsewhere", { records: [{ type: "A", name: HOST, content: "203.0.113.10" }] }, { expected: ["203.0.113.10"], found: ["198.51.100.7"] }));
    await screen.findByText("Step 2 of 8 failed");
    isOpen(2);
    expect(within(step(2)).getByText("198.51.100.7")).toBeTruthy();
    expect(within(step(2)).getAllByText("203.0.113.10").length).toBeGreaterThan(0);
    expect(within(step(2)).getByRole("button", { name: "Copy record" })).toBeTruthy();
    expect(within(step(1)).queryByRole("button", { expanded: true })).toBeNull();
    for (const n of [3, 8]) expect(within(step(n)).getByText("Waiting for step 2")).toBeTruthy();
  });

  it("everything passes: says so and offers only another look", async () => {
    const spy = show(diagnosis(null));
    await screen.findByText("Everything works");
    expect(screen.queryByText("Failed")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
  });

  it("a step that could not be confirmed is never called working", async () => {
    const d = diagnosis(null);
    d.result = "partial";
    d.steps[1] = { ...d.steps[1]!, status: "unknown", code: "behind_proxy" };
    show(d);
    await screen.findByText("Nothing failed, but not everything could be confirmed");
    expect(within(step(2)).getByText("Not confirmed")).toBeTruthy();
    expect(screen.queryByText("Everything works")).toBeNull();
  });

  it.each<[string, DomainDiagnosis, RegExp, string]>([
    ["cloudflare_proxy", diagnosis("port443", "proxy_cannot_connect", { special: "cloudflare_proxy" }), /visitors do not reach your server directly/, "Check again"],
    ["origin_certificate", diagnosis("certificate", "origin_certificate_needed", { special: "origin_certificate" }), /no certificate it accepts/, "Add certificate"],
    ["full_strict", diagnosis("certificate", "full_strict_mismatch", { special: "full_strict", sslMode: "strict", canRetryCertificate: true }), /Full \(strict\) mode and rejects/, "Retry certificate"],
    ["no_dns_token", diagnosis("record", "no_record", { special: "no_dns_token", records: [{ type: "A", name: HOST, content: "203.0.113.10" }] }), /add this record there yourself/, "Copy record"],
  ])("special case %s has its own sentence and button", async (_name, d, text, button) => {
    show(d);
    expect((await screen.findByTestId("domain-special")).textContent).toMatch(text);
    expect(screen.getByRole("button", { name: button })).toBeTruthy();
  });

  it("without a DNS account the record to copy is shown, with a way to connect one", async () => {
    show(diagnosis("record", "no_record", { special: "no_dns_token", records: [{ type: "A", name: HOST, content: "203.0.113.10" }] }));
    expect((await screen.findByTestId("dns-records")).textContent).toContain("203.0.113.10");
    expect(screen.getByRole("link", { name: "Connect DNS provider" }).getAttribute("href")).toBe("/apps/a1?section=domains");
  });

  it("asks for the certificate again; at the limit it shows when that is possible and turns the button off", async () => {
    const next = new Date(Date.now() + 3600_000).toISOString();
    show(diagnosis("certificate", "not_issued", { canRetryCertificate: true }));
    const retry = vi.spyOn(api, "retryDomainCertificate").mockResolvedValue({ state: "waiting", reason: "limit", nextAttemptAt: next });
    fireEvent.click(await screen.findByRole("button", { name: "Retry certificate" }));
    await waitFor(() => expect(retry).toHaveBeenCalledWith("a1", HOST));
    await waitFor(() => expect(within(step(8)).getByText(/Next attempt possible at/)).toBeTruthy());
    expect(screen.getByRole("button", { name: "Retry certificate" })).toHaveProperty("disabled", true);
  });

  it("after a request the button waits for that order, and only for that name", async () => {
    const other = "www.example.com";
    const d = diagnosis("certificate", "not_issued", { canRetryCertificate: true, hostnames: [HOST, other] });
    show(d);
    vi.spyOn(api, "retryDomainCertificate").mockResolvedValue({ state: "asked", reason: null, nextAttemptAt: new Date(Date.now() + 300_000).toISOString() });
    fireEvent.click(await screen.findByRole("button", { name: "Retry certificate" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry certificate" })).toHaveProperty("disabled", true));
    qc.setQueryData(["domain-check", "a1", ""], { ...d, hostname: other });
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry certificate" })).toHaveProperty("disabled", false));
  });

  it("someone who may only read sees the findings, may look again and changes nothing", async () => {
    show(diagnosis("certificate", "not_issued", { canRetryCertificate: true }), { canWrite: false });
    await screen.findByText("Step 8 of 8 failed");
    for (const name of ["Retry certificate", "Add certificate"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy(); // looking changes nothing
  });

  it("an app without a domain is told to add one first", async () => {
    show(new Error("add a domain to this app first"), { domain: null });
    expect(await screen.findByText("Add a domain to an app first.")).toBeTruthy();
  });

  it("a check that could not run is an error with a retry, not a result", async () => {
    show(new Error("network"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Everything works")).toBeNull();
  });
});

it("the link elsewhere in the panel opens this check for that name", () => {
  render(<I18nProvider><CheckDomainLink appId="a1" hostname={HOST} /></I18nProvider>);
  expect(screen.getByRole("link", { name: "Check domain" }).getAttribute("href")).toBe(`/domains/a1?host=${HOST}`);
});

describe("DomainCheck: post-quantum key exchange", () => {
  it("shows the answer, and says when it is Cloudflare's edge", async () => {
    show(diagnosis(null, "", { pq: { answer: "no", edge: true } }));
    const line = await screen.findByTestId("domain-pq");
    expect(line.textContent).toContain("Post-quantum key exchange: no.");
    expect(line.textContent).toContain("Cloudflare's edge");
  });

  it("says nothing when it was not looked at", async () => {
    show(diagnosis(null, ""));
    await screen.findByText("Everything works");
    expect(screen.queryByTestId("domain-pq")).toBeNull();
  });
});
