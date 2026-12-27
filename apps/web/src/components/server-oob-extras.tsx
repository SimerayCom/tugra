"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, ExternalLink, TriangleAlert } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";
import { useT } from "../i18n/provider";
import { Badge, Btn, Spinner } from "./ui";
import { Modal } from "./modal";
import { fieldStyle } from "./form";
import { useToast } from "./toast";
import { TypedConfirmField } from "./typed-confirm-field";
import type { OobFirewall, OobFirewallRisk, OobSnapshot, OobStatus, OobUpgradeOffer } from "../lib/types";
import { formatDate } from "../lib/format-time";
import { Button } from "@/components/shadcn/button";
import { CheckInput } from "@/components/native-controls";

/** Where an upgrade is ordered: Contabo's own customer panel. */
const CONTABO_PANEL_URL = "https://my.contabo.com/";
/** What the hub (and Contabo) accept as a snapshot name. */
const SNAPSHOT_NAME = /^[A-Za-z0-9 -]{1,30}$/;
const RISK_KEYS: Record<OobFirewallRisk, string> = { ssh: "oob.firewalls.riskSsh", replies: "oob.firewalls.riskReplies" };

const muted = { fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 } as const;
const row = { border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 10px", fontSize: 13, minWidth: 0, wordBreak: "break-word" } as const;
const listStyle = { listStyle: "none", margin: "0 0 10px", padding: 0, display: "grid", gap: 6 } as const;
const actionsRow = { display: "flex", flexWrap: "wrap", gap: 8, marginTop: 6 } as const;

const day = (iso: string) => (Number.isNaN(Date.parse(iso)) ? iso : formatDate(iso));

/**
 * The provider operations beyond power, on the out-of-band card: snapshots, firewalls and upgrade offers. Each section
 * reads the provider only once it is opened (the provider rate-limits).
 */
export function ServerOobExtras({ id, serverName, features }: { id: string; serverName: string; features: NonNullable<OobStatus["features"]> }) {
  const t = useT();
  return (
    <>
      {features.snapshots && (
        <Section title={t("oob.snapshots.title")}>
          <Snapshots id={id} serverName={serverName} />
        </Section>
      )}
      {features.firewalls && (
        <Section title={t("oob.firewalls.title")}>
          <Firewalls id={id} serverName={serverName} />
        </Section>
      )}
      {features.upgradeOffers && (
        <Section title={t("oob.offers.title")}>
          <Offers id={id} />
        </Section>
      )}
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <div style={{ marginTop: 12, borderTop: "1px solid var(--c-bd)", paddingTop: 4 }}>
      <Button variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)} className="h-auto min-h-11 w-full shrink cursor-pointer justify-start gap-1.5 p-0 text-left text-[13px] font-semibold whitespace-normal">
        <Icon size={14} aria-hidden /> {title}
      </Button>
      {open && <div>{children}</div>}
    </div>
  );
}

function Loading({ error, loading }: { error: Error | null; loading: boolean }) {
  const t = useT();
  if (error) return <div role="alert" style={{ color: "var(--c-r)", fontSize: 12 }}>{error.message}</div>;
  if (!loading) return null;
  return <span style={{ ...muted, display: "inline-flex", alignItems: "center", gap: 6 }}><Spinner /> {t("oob.loading")}</span>;
}

/** A confirmation where a given text must be typed; `risk` adds lines that have to be accepted as well. */
function TypedDialog({ title, body, expected, label, confirmLabel, done, risk, run, onClose }: {
  title: string;
  body: string;
  expected: string;
  label: string;
  confirmLabel: string;
  done: string;
  risk?: string[];
  run: (typed: string, accepted: boolean) => Promise<unknown>;
  onClose: (changed: boolean) => void;
}) {
  const t = useT();
  const toast = useToast();
  const [typed, setTyped] = useState("");
  const [accepted, setAccepted] = useState(false);
  const send = useMutation({
    mutationFn: () => run(typed, accepted),
    onSuccess: () => {
      toast(done, "success");
      onClose(true);
    },
  });
  // The hub reads the rules again: it can see a risk the list did not have.
  const hubRisks = send.error instanceof ApiError && send.error.code === "oob_firewall_access_risk" ? (send.error.data?.risks as OobFirewallRisk[] | undefined) : undefined;
  const risks = risk?.length ? risk : (hubRisks?.map((r) => t(RISK_KEYS[r])) ?? []);
  const can = expected.length > 0 && typed === expected && (!risks.length || accepted) && !send.isPending;
  return (
    <Modal onClose={() => onClose(false)} labelledBy="oob-extra-title" closeOnBackdrop={false}>
      <h3 id="oob-extra-title" style={{ margin: "0 0 10px", fontSize: 15, wordBreak: "break-word" }}>{title}</h3>
      <p style={{ fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5, margin: "0 0 12px" }}>{body}</p>
      {risks.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          {risks.map((r) => <Warning key={r}>{r}</Warning>)}
          <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13, minHeight: 44, cursor: "pointer" }}>
            <CheckInput checked={accepted} onChange={(e) => setAccepted(e.target.checked)} style={{ marginTop: 3 }} />
            <span>{t("oob.firewalls.acceptRisk")}</span>
          </label>
        </div>
      )}
      <TypedConfirmField expected={expected} value={typed} onChange={setTyped} onEnter={() => { if (can) send.mutate(); }} label={label} />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
        <Btn variant="ghost" onClick={() => onClose(false)} disabled={send.isPending}>{t("oob.confirm.cancel")}</Btn>
        <Btn variant="danger" onClick={() => send.mutate()} disabled={!can} loading={send.isPending}>{confirmLabel}</Btn>
      </div>
      {send.isError && <div role="alert" style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(send.error as Error).message}</div>}
    </Modal>
  );
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <div role="note" style={{ display: "flex", alignItems: "flex-start", gap: 6, color: "var(--c-am)", fontSize: 12, lineHeight: 1.5, marginBottom: 6 }}>
      <TriangleAlert size={13} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
      <span>{children}</span>
    </div>
  );
}

function Snapshots({ id, serverName }: { id: string; serverName: string }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const key = ["server-oob-snapshots", id];
  const q = useQuery({ queryKey: key, queryFn: () => api.oobSnapshots(id), staleTime: 30_000 });
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [dialog, setDialog] = useState<{ kind: "rollback" | "delete"; snap: OobSnapshot } | null>(null);
  const create = useMutation({
    mutationFn: () => api.oobCreateSnapshot(id, { name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}) }),
    onSuccess: () => {
      toast(t("oob.snapshots.createSent"), "success");
      setName("");
      setDescription("");
      qc.invalidateQueries({ queryKey: key });
    },
  });
  const valid = SNAPSHOT_NAME.test(name.trim());
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid && !create.isPending) create.mutate();
  };
  const close = (changed: boolean) => {
    setDialog(null);
    if (changed) qc.invalidateQueries({ queryKey: key });
  };
  const expected = dialog ? (dialog.kind === "rollback" ? serverName : dialog.snap.name || dialog.snap.id) : "";

  return (
    <div>
      <p style={{ ...muted, margin: "0 0 10px" }}>{t("oob.snapshots.intro")}</p>
      <Loading loading={q.isLoading} error={q.error as Error | null} />
      {q.data && q.data.length === 0 && <p style={muted}>{t("oob.snapshots.none")}</p>}
      {!!q.data?.length && (
        <ul style={listStyle}>
          {q.data.map((s) => (
            <li key={s.id} style={row}>
              <strong>{s.name || s.id}</strong>
              <div style={muted}>
                {[s.description, s.createdAt ? t("oob.snapshots.created", { date: day(s.createdAt) }) : "", s.autoDeleteAt ? t("oob.snapshots.autoDelete", { date: day(s.autoDeleteAt) }) : ""].filter(Boolean).join(" · ")}
              </div>
              <div style={actionsRow}>
                <Btn variant="dangerGhost" aria-label={t("oob.snapshots.rollbackLabel", { name: s.name || s.id })} onClick={() => setDialog({ kind: "rollback", snap: s })}>{t("oob.snapshots.rollback")}</Btn>
                <Btn variant="ghost" aria-label={t("oob.snapshots.deleteLabel", { name: s.name || s.id })} onClick={() => setDialog({ kind: "delete", snap: s })}>{t("oob.snapshots.delete")}</Btn>
              </div>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={submit} style={{ display: "grid", gap: 8, maxWidth: 420 }}>
        <label style={{ ...muted, display: "grid", gap: 4 }}>
          {t("oob.snapshots.name")}
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={30} style={{ ...fieldStyle, minHeight: 44 }} />
        </label>
        <span style={{ fontSize: 12, color: name && !valid ? "var(--c-r)" : "var(--c-tx3)" }}>{t("oob.snapshots.nameHint")}</span>
        <label style={{ ...muted, display: "grid", gap: 4 }}>
          {t("oob.snapshots.description")}
          <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={255} style={{ ...fieldStyle, minHeight: 44 }} />
        </label>
        <div><Btn type="submit" disabled={!valid} loading={create.isPending}>{t("oob.snapshots.create")}</Btn></div>
        {create.isError && <div role="alert" style={{ color: "var(--c-r)", fontSize: 12 }}>{(create.error as Error).message}</div>}
      </form>
      {dialog && (
        <TypedDialog
          title={dialog.kind === "rollback" ? t("oob.snapshots.rollbackTitle", { server: serverName, name: dialog.snap.name || dialog.snap.id }) : t("oob.snapshots.deleteTitle", { name: dialog.snap.name || dialog.snap.id })}
          body={t(dialog.kind === "rollback" ? "oob.snapshots.rollbackBody" : "oob.snapshots.deleteBody")}
          expected={expected}
          label={t(dialog.kind === "rollback" ? "oob.confirm.typeToConfirm" : "oob.confirm.typeSnapshot", { name: expected })}
          confirmLabel={t(dialog.kind === "rollback" ? "oob.snapshots.rollback" : "oob.snapshots.delete")}
          done={t(dialog.kind === "rollback" ? "oob.snapshots.rollbackSent" : "oob.snapshots.deleted")}
          run={(typed) => (dialog.kind === "rollback" ? api.oobRollbackSnapshot(id, dialog.snap.id, typed) : api.oobDeleteSnapshot(id, dialog.snap.id, typed))}
          onClose={close}
        />
      )}
    </div>
  );
}

function Firewalls({ id, serverName }: { id: string; serverName: string }) {
  const t = useT();
  const qc = useQueryClient();
  const key = ["server-oob-firewalls", id];
  const q = useQuery({ queryKey: key, queryFn: () => api.oobFirewalls(id), staleTime: 30_000 });
  const [dialog, setDialog] = useState<OobFirewall | null>(null);
  const close = (changed: boolean) => {
    setDialog(null);
    if (changed) qc.invalidateQueries({ queryKey: key });
  };
  const rule = (r: OobFirewall["rules"][number]) =>
    t("oob.firewalls.rule", {
      protocol: r.protocol ? r.protocol.toUpperCase() : t("oob.firewalls.anyProtocol"),
      ports: r.ports.length ? r.ports.join(", ") : t("oob.firewalls.anyPort"),
      sources: r.sources.length ? r.sources.join(", ") : t("oob.firewalls.noSource"),
    });

  return (
    <div>
      <p style={{ ...muted, margin: "0 0 10px" }}>{t("oob.firewalls.intro")}</p>
      <Loading loading={q.isLoading} error={q.error as Error | null} />
      {q.data && q.data.length === 0 && <p style={muted}>{t("oob.firewalls.none")}</p>}
      {!!q.data?.length && (
        <ul style={listStyle}>
          {q.data.map((f) => (
            <li key={f.id} style={row}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                <strong>{f.name}</strong>
                <Badge tone={f.active ? "ok" : "muted"}>{t(f.active ? "oob.firewalls.active" : "oob.firewalls.inactive")}</Badge>
                {f.assigned && <Badge tone="ok">{t("oob.firewalls.assigned")}</Badge>}
              </div>
              <div style={muted}>{[f.description, t("oob.firewalls.servers", { count: f.serverCount })].filter(Boolean).join(" · ")}</div>
              <details>
                <summary style={{ ...muted, cursor: "pointer" }}>{t("oob.firewalls.rules")}</summary>
                {f.rules.length === 0 ? (
                  <p style={muted}>{t("oob.firewalls.noRules")}</p>
                ) : (
                  <ul style={{ ...muted, margin: "4px 0", paddingLeft: 18 }}>
                    {f.rules.map((r, i) => (
                      <li key={i}>{[r.name, rule(r), r.active ? "" : t("oob.firewalls.ruleOff")].filter(Boolean).join(" · ")}</li>
                    ))}
                  </ul>
                )}
              </details>
              <div style={actionsRow}>
                <Btn variant="ghost" aria-label={t(f.assigned ? "oob.firewalls.unassignLabel" : "oob.firewalls.assignLabel", { name: f.name })} onClick={() => setDialog(f)}>
                  {t(f.assigned ? "oob.firewalls.unassign" : "oob.firewalls.assign")}
                </Btn>
              </div>
            </li>
          ))}
        </ul>
      )}
      {dialog && (
        <TypedDialog
          title={t(dialog.assigned ? "oob.firewalls.unassignTitle" : "oob.firewalls.assignTitle", { name: dialog.name, server: serverName })}
          body={t(dialog.assigned ? "oob.firewalls.unassignBody" : "oob.firewalls.assignBody")}
          expected={serverName}
          label={t("oob.confirm.typeToConfirm", { name: serverName })}
          confirmLabel={t(dialog.assigned ? "oob.firewalls.unassign" : "oob.firewalls.assign")}
          done={t(dialog.assigned ? "oob.firewalls.unassignSent" : "oob.firewalls.assignSent")}
          risk={dialog.assigned ? undefined : dialog.risks.map((r) => t(RISK_KEYS[r]))}
          run={(typed, accepted) =>
            dialog.assigned ? api.oobUnassignFirewall(id, dialog.id, typed) : api.oobAssignFirewall(id, dialog.id, { confirmName: typed, ...(accepted ? { acceptAccessRisk: true } : {}) })
          }
          onClose={close}
        />
      )}
    </div>
  );
}

function Offers({ id }: { id: string }) {
  const t = useT();
  const q = useQuery({ queryKey: ["server-oob-offers", id], queryFn: () => api.oobUpgradeOffers(id), staleTime: 60_000 });
  const lines = (o: OobUpgradeOffer) =>
    [
      o.price === null ? "" : t("oob.offers.price", { value: o.price }),
      o.priceDifference === null ? "" : t("oob.offers.difference", { value: o.priceDifference }),
      o.priceDifferenceWithStorage === null ? "" : t("oob.offers.differenceStorage", { value: o.priceDifferenceWithStorage }),
      o.locationChangeRequired ? t("oob.offers.location") : "",
    ].filter(Boolean);
  return (
    <div>
      <p style={{ ...muted, margin: "0 0 10px" }}>{t("oob.offers.intro")}</p>
      <Loading loading={q.isLoading} error={q.error as Error | null} />
      {q.data && q.data.length === 0 && <p style={muted}>{t("oob.offers.none")}</p>}
      {!!q.data?.length && (
        <ul style={listStyle}>
          {q.data.map((o, i) => (
            <li key={`${o.productId}-${i}`} style={row}>
              <strong>{o.name}</strong>
              <div style={muted}>{t("oob.offers.size", { cpu: o.cpuCores ?? "?", ram: o.ramGb ?? "?", disk: o.diskGb ?? "?" })}</div>
              <div style={muted}>{lines(o).join(" · ")}</div>
            </li>
          ))}
        </ul>
      )}
      <a href={CONTABO_PANEL_URL} target="_blank" rel="noopener noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, minHeight: 44 }}>
        <ExternalLink size={13} aria-hidden /> {t("oob.offers.panel")}
      </a>
    </div>
  );
}
