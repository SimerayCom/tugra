"use client";

import { TeamPicker } from "../../../../components/team-picker";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../../../lib/api";
import { roleLabel } from "../../../../lib/status";
import { formatMoney } from "../../../../lib/format";
import { formatDate } from "../../../../lib/format-time";
import { useT } from "../../../../i18n/provider";
import { CheckInput } from "@/components/native-controls";
import { Button } from "@/components/shadcn/button";
import { OpProgress } from "../../../../components/progress-view";
import { BackLink, Btn, Spinner } from "../../../../components/ui";
import { Field, Select, TextInput, fieldStyle } from "../../../../components/form";
import { CopyBtn } from "../../../../components/copy-row";
import { InstallTransportNote } from "../../../../components/install-transport-note";
import { HelpLink } from "../../../../components/help-link";
import { ServerAccessHelp } from "../../../../components/server-access-help";
import type { ServerView } from "../../../../lib/types";
import { HETZNER_LOCATIONS, HETZNER_SERVER_TYPES } from "../../../../lib/hetzner-catalog";
import { PageTitle } from "../../../../components/page-header";

export default function NewServerPage() {
  const t = useT();
  const [mode, setMode] = useState<"manual" | "bulk" | "cloud">("manual");
  const wide = mode === "bulk";

  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: wide ? 640 : 480 }}>
      <BackLink href="/servers" label={t("common.backTo", { target: t("nav.servers") })} />
      <PageTitle title={t("servers.newTitle")} actions={<HelpLink guide="add-a-server" />} />

      <div role="tablist" style={{ display: "flex", gap: 6, marginBottom: 18, flexWrap: "wrap" }}>
        <TabBtn active={mode === "manual"} onClick={() => setMode("manual")}>{t("servers.manualTab")}</TabBtn>
        <TabBtn active={mode === "bulk"} onClick={() => setMode("bulk")}>{t("servers.bulkTab")}</TabBtn>
        <TabBtn active={mode === "cloud"} onClick={() => setMode("cloud")}>{t("servers.provisionTab")}</TabBtn>
      </div>

      {mode === "manual" ? <ManualForm /> : mode === "bulk" ? <BulkForm /> : <CloudForm />}
    </div>
  );
}

function TabBtn({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <Button
      variant={active ? "default" : "outline"}
      size="lg"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className="h-auto min-h-8 cursor-pointer px-3 py-1.5 text-[13px]"
    >
      {children}
    </Button>
  );
}

function ManualForm() {
  const t = useT();
  const router = useRouter();
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const [name, setName] = useState("");
  const [teamId, setTeamId] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  // The import's first step links here with the source server's name and the target team (`?name=...&team=...`). Both are only a
  // starting point: the name is trimmed and capped, and the team counts only when it is one of yours.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const n = q.get("name")?.trim().slice(0, 100);
    if (n) setName((cur) => cur || n);
  }, []);
  useEffect(() => {
    const want = new URLSearchParams(window.location.search).get("team");
    if (want && teams.some((tm) => tm.id === want)) setTeamId(want);
  }, [teams]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const res = await api.createServer(name, teamId);
      router.replace(`/servers/${res.server.id}`); // stable, refresh-safe install URL
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("servers.createFailed"));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Field label={t("servers.nameOptional")} hint={t("servers.nameHint")}>
        <TextInput value={name} onChange={(e) => setName(e.target.value)} placeholder={t("servers.namePlaceholder")} />
      </Field>
      <Field label={t("common.team")}>
        <TeamPicker value={teamId} onChange={setTeamId} autoSelectFirst required teams={teams.map((tm) => ({ id: tm.id, name: `${tm.name} (${roleLabel(t, tm.role)})` }))} />
      </Field>
      {err && <div style={{ color: "var(--c-r)", fontSize: 13 }}>{err}</div>}
      <div><Btn type="submit" disabled={busy}>{busy ? "…" : t("servers.create")}</Btn></div>
      <ServerAccessHelp />
    </form>
  );
}

function BulkForm() {
  const t = useT();
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const [names, setNames] = useState("");
  const [teamId, setTeamId] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ server: ServerView; installCommand: string }[] | null>(null);

  // One name per line; trim, drop blanks, de-dupe (the server also does this — we mirror it for the live count).
  const unique = [...new Set(names.split("\n").map((n) => n.trim()).filter(Boolean))];

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const res = await api.createServersBulk(unique, teamId);
      setCreated(res.servers);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("servers.createFailed"));
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    const allCmds = created.map((c) => c.installCommand).join("\n");
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>{t("servers.bulkCreated", { n: created.length })}</div>
        <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: 0, lineHeight: 1.5 }}>{t("servers.bulkCreatedHint")}</p>
        <div><CopyBtn text={allCmds} label={t("servers.bulkCopyAll")} /></div>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {created.map((c) => (
            <div key={c.server.id} style={{ border: "1px solid var(--c-bd)", borderRadius: 8, padding: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <Link href={`/servers/${c.server.id}`} style={{ fontWeight: 600, fontSize: 13, color: "var(--c-lapis)" }}>{c.server.name}</Link>
                <CopyBtn text={c.installCommand} />
              </div>
              <code className="mono" style={{ display: "block", fontSize: 12, color: "var(--c-tx3)", wordBreak: "break-all", marginTop: 6 }}>{c.installCommand}</code>
              <InstallTransportNote command={c.installCommand} />
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Field label={t("servers.bulkNames")} htmlFor="bulk-names">
        <textarea
          id="bulk-names"
          value={names}
          onChange={(e) => setNames(e.target.value)}
          rows={6}
          placeholder={"web-1\nweb-2\ndb-1"}
          style={{ ...fieldStyle, minHeight: 120, fontFamily: "var(--font-mono, monospace)", resize: "vertical" }}
        />
      </Field>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: -6 }}>{t("servers.bulkNamesHint", { n: unique.length })}</div>
      <Field label={t("common.team")}>
        <TeamPicker value={teamId} onChange={setTeamId} autoSelectFirst required teams={teams.map((tm) => ({ id: tm.id, name: `${tm.name} (${roleLabel(t, tm.role)})` }))} />
      </Field>
      {err && <div style={{ color: "var(--c-r)", fontSize: 13 }}>{err}</div>}
      <div><Btn type="submit" disabled={busy || unique.length === 0 || !teamId}>{busy ? "…" : t("servers.bulkCreate", { n: unique.length })}</Btn></div>
    </form>
  );
}

/** The providers this form can create a server at. */
const CLOUDS: readonly string[] = ["hetzner", "contabo"];

function CloudForm() {
  const t = useT();
  const router = useRouter();
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const { data: creds = [] } = useQuery({ queryKey: ["cloudCredentials"], queryFn: () => api.listCloudCredentials() });
  const [name, setName] = useState("");
  const [teamId, setTeamId] = useState("");
  const [credentialId, setCredentialId] = useState("");
  const [location, setLocation] = useState(HETZNER_LOCATIONS[0].value);
  const [serverType, setServerType] = useState(HETZNER_SERVER_TYPES[0].value);
  const [planValue, setPlanValue] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  // Only credentials of the caller's chosen team can provision.
  const teamCreds = creds.filter((c) => CLOUDS.includes(c.provider) && c.teamId === teamId);
  const contabo = teamCreds.find((c) => c.id === credentialId)?.provider === "contabo";
  const offer = useQuery({ queryKey: ["orderOffer", "contabo"], queryFn: () => api.getOrderOffer("contabo"), enabled: contabo });
  const plan = contabo ? (offer.data?.plans.find((p) => p.value === planValue) ?? offer.data?.plans[0]) : undefined;
  const price = plan && offer.data ? formatMoney(plan.monthlyCents, offer.data.currency) : "";

  // Whoever agreed did so to one price for one server.
  useEffect(() => setAgreed(false), [credentialId, plan?.value, price, offer.data?.periodMonths, offer.data?.vatIncluded]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const base = { teamId, name, cloudCredentialId: credentialId };
      const server = await api.provisionServer(
        contabo && offer.data && plan
          ? { ...base, provider: "contabo", location: offer.data.locations[0].value, serverType: plan.value, order: { monthlyCents: plan.monthlyCents, currency: offer.data.currency, periodMonths: offer.data.periodMonths } }
          : { ...base, provider: "hetzner", location, serverType },
      );
      router.replace(`/servers/${server.id}`); // falls straight into the PENDING→ONLINE poll
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("servers.provisionFailed"));
      setBusy(false);
      if (contabo) {
        setAgreed(false); // a paid order is never one click away from being sent again
        void offer.refetch();
      }
    }
  };

  return (
    <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Field label={t("servers.name")} htmlFor="cloud-name">
        <TextInput id="cloud-name" value={name} onChange={(e) => setName(e.target.value)} required />
      </Field>
      <Field label={t("common.team")}>
        <TeamPicker value={teamId} onChange={(v) => { setTeamId(v); setCredentialId(""); }} autoSelectFirst required teams={teams.map((tm) => ({ id: tm.id, name: `${tm.name} (${roleLabel(t, tm.role)})` }))} />
      </Field>
      {teamCreds.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--c-tx3)" }}>
          {t("servers.noCloudCredential")} <a href="/cloud-credentials" className="tg-textlink" style={{ color: "var(--c-lapis)" }}>{t("servers.addCloudCredential")}</a>
        </div>
      ) : (
        <>
          <Field label={t("servers.credential")}>
            <Select value={credentialId} onChange={setCredentialId} autoSelectFirst required placeholder={t("servers.pickCredential")}
              options={teamCreds.map((c) => ({ value: c.id, label: c.name }))} />
          </Field>
          {contabo ? (
            <>
              {offer.isLoading && <Spinner />}
              {offer.isError && <div role="alert" style={{ color: "var(--c-r)", fontSize: 13 }}>{(offer.error as Error).message}</div>}
              {offer.data && plan && (
                <>
                  <Field label={t("servers.serverType")} htmlFor="cloud-plan">
                    <Select id="cloud-plan" value={plan.value} onChange={setPlanValue}
                      options={offer.data.plans.map((p) => ({ value: p.value, label: t("servers.order.plan", { name: p.label, cores: p.cores, memory: p.memoryGb, disk: p.diskGb ?? 0, price: formatMoney(p.monthlyCents, offer.data.currency) }) }))} />
                  </Field>
                  <div style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 12, fontSize: 13, color: "var(--c-tx2)", display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ fontSize: 16, fontWeight: 600, color: "var(--c-tx)" }}>{t(offer.data.vatIncluded ? "servers.order.priceVat" : "servers.order.price", { price })}</div>
                    <div>{t("servers.order.contract", { n: offer.data.periodMonths })}</div>
                    <div>
                      {t("servers.order.source", { date: formatDate(`${offer.data.priceDate}T12:00:00Z`) })}{" "}
                      <a href={offer.data.priceSource} target="_blank" rel="noopener noreferrer" className="tg-textlink" style={{ color: "var(--c-lapis)" }}>{t("servers.order.sourceLink")}</a>
                    </div>
                    <div>{t("servers.order.slow")}</div>
                    <label style={{ display: "flex", gap: 8, alignItems: "flex-start", color: "var(--c-tx)" }}>
                      <CheckInput checked={agreed} onChange={(e) => setAgreed(e.target.checked)} style={{ marginTop: 3 }} />
                      <span>{t("servers.order.agree", { price })}</span>
                    </label>
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              <Field label={t("servers.location")}>
                <Select value={location} onChange={setLocation} options={HETZNER_LOCATIONS} />
              </Field>
              <Field label={t("servers.serverType")}>
                <Select value={serverType} onChange={setServerType} options={HETZNER_SERVER_TYPES} />
              </Field>
            </>
          )}
          {err && <div role="alert" style={{ color: "var(--c-r)", fontSize: 13 }}>{err}</div>}
          {busy && <OpProgress title={t("progressRun.orderRunning")} />}
          <div><Btn type="submit" disabled={busy || !credentialId || (contabo && (!plan || !agreed))}>{busy ? "…" : contabo ? t("servers.order.submit") : t("servers.provision")}</Btn></div>
        </>
      )}
    </form>
  );
}
