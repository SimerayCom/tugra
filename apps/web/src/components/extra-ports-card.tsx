"use client";

import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { Plus } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { Btn } from "./ui";
import { ConfigCard, NumberInput, Select, useSaveFeedback } from "./form";
import { RowRemoveButton } from "./row-remove-button";
import { CheckInput } from "@/components/native-controls";

type PortRow = { hostPort: string; hostPortEnd: string; containerPort: string; protocol: "tcp" | "udp"; loopback: boolean; hostIp: string };

/** The most host ports one range may publish (the hub refuses more). */
const RANGE_MAX = 1000;

/** A literal IPv4 or IPv6 address other than the unspecified one (the hub checks it again). */
function looksLikeIp(s: string): boolean {
  if (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s)) return s !== "0.0.0.0" && s.split(".").every((o) => Number(o) <= 255);
  return /^[0-9a-fA-F:]+$/.test(s) && s.includes(":") && !s.split(":").every((g) => g === "" || /^0+$/.test(g));
}

/**
 * Publish extra host ports beyond the app's main port. Each row validates (whole 1..65535, both
 * ports present, host-port+protocol unique) and Save is blocked on any error — a half-filled row
 * used to be silently dropped on save (data loss). Rows wrap on narrow cards, and removing a row
 * that mirrors live config confirms first.
 */
export function ExtraPortsCard({ id, ports }: { id: string; ports: { hostPort: number; hostPortEnd?: number; containerPort: number; protocol: "tcp" | "udp"; bind?: "public" | "loopback"; hostIp?: string }[] }) {
  const t = useT();
  const qc = useQueryClient();
  const feedback = useSaveFeedback("apps.saved");
  const fromProps = useCallback((): PortRow[] => ports.map((p) => ({ hostPort: String(p.hostPort), hostPortEnd: p.hostPortEnd ? String(p.hostPortEnd) : "", containerPort: String(p.containerPort), protocol: p.protocol, loopback: p.bind === "loopback", hostIp: p.hostIp ?? "" })), [ports]);
  const [rows, setRows] = useState<PortRow[]>(fromProps);
  useEffect(() => { setRows(fromProps()); }, [fromProps]);
  const setRow = (i: number, patch: Partial<PortRow>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  // A port must be a whole 1..65535; a row needs BOTH ports or neither (a half-filled row used to
  // be silently dropped on save → data loss); and a host-port+protocol pair must be unique.
  const portErr = (v: string): string | null => {
    const s = v.trim();
    if (!/^\d+$/.test(s)) return t("apps.extraPortInvalid");
    const n = Number(s);
    if (n < 1 || n > 65535) return t("apps.extraPortRange");
    return null;
  };
  const complete = (r: PortRow) => r.hostPort.trim() !== "" && r.containerPort.trim() !== "";
  // every host port a row takes (one, or each port of its range when the range end is valid)
  const hostPortsOf = (r: PortRow): number[] => {
    const h = Number(r.hostPort), e = Number(r.hostPortEnd);
    const end = r.hostPortEnd.trim() && Number.isInteger(e) && e > h && e - h < RANGE_MAX ? e : h;
    return Array.from({ length: end - h + 1 }, (_, i) => h + i);
  };
  const comboCount = new Map<string, number>();
  for (const r of rows) if (complete(r) && !portErr(r.hostPort) && !portErr(r.containerPort)) {
    for (const port of hostPortsOf(r)) {
      const k = `${port}/${r.protocol}`;
      comboCount.set(k, (comboCount.get(k) ?? 0) + 1);
    }
  }
  const rowErr = (r: PortRow): { field: "host" | "container" | "both" | "end" | "ip"; msg: string } | null => {
    const h = r.hostPort.trim(), c = r.containerPort.trim();
    if (!h && !c) return null; // an empty row is dropped on save, not an error
    if (!h || !c) return { field: "both", msg: t("apps.extraPortIncomplete") };
    const he = portErr(h); if (he) return { field: "host", msg: he };
    const ce = portErr(c); if (ce) return { field: "container", msg: ce };
    const end = r.hostPortEnd.trim();
    if (end) {
      const ee = portErr(end); if (ee) return { field: "end", msg: ee };
      const span = Number(end) - Number(h);
      if (span <= 0 || span >= RANGE_MAX || Number(c) + span > 65535) return { field: "end", msg: t("apps.extraPortRangeEnd", { max: RANGE_MAX }) };
    }
    if (r.hostIp.trim() && !r.loopback && !looksLikeIp(r.hostIp.trim())) return { field: "ip", msg: t("apps.extraPortIpInvalid") };
    const dup = hostPortsOf(r).find((port) => (comboCount.get(`${port}/${r.protocol}`) ?? 0) > 1);
    if (dup !== undefined) return { field: "host", msg: t("apps.extraPortDup", { port: String(dup), protocol: r.protocol.toUpperCase() }) };
    return null;
  };
  const errors = rows.map(rowErr);
  const hasError = errors.some(Boolean);

  const keyOf = (r: PortRow) => `${Number(r.hostPort)}-${r.hostPortEnd.trim()}/${Number(r.containerPort)}/${r.protocol}${r.loopback ? "/lo" : `/${r.hostIp.trim()}`}`;
  const toKeys = (rs: PortRow[]) => rs.filter(complete).map(keyOf);
  const savedKeys = toKeys(fromProps());
  const dirty = JSON.stringify(toKeys(rows)) !== JSON.stringify(savedKeys);
  const savedSet = new Set(savedKeys);
  const isPersisted = (r: PortRow) => complete(r) && savedSet.has(keyOf(r));
  // A port published on every interface is reached around the proxy (IP allowlist, Cloudflare lock, auth) and past the host firewall.
  const anyPublic = rows.some((r) => complete(r) && !r.loopback && !r.hostIp.trim());

  const save = useMutation({
    mutationFn: () =>
      api.setAppExtraPorts(
        id,
        rows.filter(complete).map((r) => ({
          hostPort: Number(r.hostPort),
          ...(r.hostPortEnd.trim() ? { hostPortEnd: Number(r.hostPortEnd) } : {}),
          containerPort: Number(r.containerPort),
          protocol: r.protocol,
          ...(r.loopback ? { bind: "loopback" as const } : r.hostIp.trim() ? { hostIp: r.hostIp.trim() } : {}),
        })),
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    ...feedback,
  });

  const cell = (err: boolean): CSSProperties => ({ flex: "1 1 96px", minWidth: 0, ...(err ? { borderColor: "var(--c-r)" } : {}) });

  return (
    <ConfigCard
      title={t("apps.extraPorts")}
      desc={t("apps.extraPortsDesc")}
      dirty={dirty}
      saving={save.isPending}
      saveDisabled={hasError}
      onSave={() => save.mutate()}
      actions={<Btn variant="ghost" icon={Plus} onClick={() => setRows((rs) => [...rs, { hostPort: "", hostPortEnd: "", containerPort: "", protocol: "tcp", loopback: true, hostIp: "" }])}>{t("apps.extraPortAdd")}</Btn>}
    >
      {rows.length === 0 ? (
        <div style={{ fontSize: 12, color: "var(--c-tx3)", padding: "4px 0 2px" }}>{t("apps.extraPortsEmpty")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {rows.map((r, i) => {
            const e = errors[i];
            return (
              <div key={i} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <NumberInput style={cell(e?.field === "host" || e?.field === "both")} min={1} max={65535} placeholder={t("apps.extraPortHost")} aria-label={t("apps.extraPortHost")} value={r.hostPort} onChange={(ev) => setRow(i, { hostPort: ev.target.value })} aria-invalid={e?.field === "host" || e?.field === "both"} />
                  <NumberInput style={cell(e?.field === "end")} min={1} max={65535} placeholder={t("apps.extraPortHostEnd")} aria-label={t("apps.extraPortHostEnd")} value={r.hostPortEnd} onChange={(ev) => setRow(i, { hostPortEnd: ev.target.value })} aria-invalid={e?.field === "end"} />
                  <span style={{ color: "var(--c-tx3)" }}>:</span>
                  <NumberInput style={cell(e?.field === "container" || e?.field === "both")} min={1} max={65535} placeholder={t("apps.extraPortContainer")} aria-label={t("apps.extraPortContainer")} value={r.containerPort} onChange={(ev) => setRow(i, { containerPort: ev.target.value })} aria-invalid={e?.field === "container" || e?.field === "both"} />
                  <Select value={r.protocol} onChange={(v) => setRow(i, { protocol: v as "tcp" | "udp" })} ariaLabel={t("apps.extraPortProtocol")} options={[{ value: "tcp", label: "TCP" }, { value: "udp", label: "UDP" }]} style={{ flex: "0 0 92px", width: 92 }} />
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--c-tx2)" }} title={t("apps.extraPortLoopbackDesc")}>
                    <CheckInput checked={r.loopback} onChange={(ev) => setRow(i, { loopback: ev.target.checked })} />
                    {t("apps.extraPortLoopback")}
                  </label>
                  <input
                    className="mono"
                    value={r.loopback ? "" : r.hostIp}
                    disabled={r.loopback}
                    spellCheck={false}
                    placeholder={t("apps.extraPortIp")}
                    aria-label={t("apps.extraPortIp")}
                    aria-invalid={e?.field === "ip"}
                    title={t("apps.extraPortIpDesc")}
                    onChange={(ev) => setRow(i, { hostIp: ev.target.value })}
                    style={{ ...cell(e?.field === "ip"), fontSize: 12, minHeight: 36, padding: "0 8px", color: "var(--c-tx)", background: "var(--c-el)", border: `1px solid ${e?.field === "ip" ? "var(--c-r)" : "var(--c-bd)"}`, borderRadius: "var(--r1)" }}
                  />
                  <RowRemoveButton label={t("apps.remove")} confirm={isPersisted(r)} confirmBody={t("apps.extraPortRemoveConfirm")} onRemove={() => setRows((rs) => rs.filter((_, j) => j !== i))} />
                </div>
                {e && <span role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{e.msg}</span>}
              </div>
            );
          })}
          {anyPublic && <span role="note" style={{ fontSize: 12, color: "var(--c-am)" }}>{t("apps.extraPortPublicWarning")}</span>}
        </div>
      )}
    </ConfigCard>
  );
}
