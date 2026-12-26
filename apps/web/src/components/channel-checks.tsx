"use client";

import Link from "next/link";
import { useT } from "../i18n/provider";
import { Checkbox } from "./form";

/** Which of a team's channels a monitor alerts. */
export function ChannelChecks({ channels, value, onChange }: { channels: { id: string; name: string }[]; value: string[]; onChange: (ids: string[]) => void }) {
  const t = useT();
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  return (
    <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
      <legend style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", padding: 0, marginBottom: 6 }}>{t("monitors.channels")}</legend>
      {channels.length > 0 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
          {channels.map((c) => <Checkbox key={c.id} checked={value.includes(c.id)} onChange={() => toggle(c.id)} label={c.name} />)}
        </div>
      ) : (
        <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>
          {t("monitors.channelsEmpty")} <Link href="/notifications" style={{ color: "var(--c-lapis)" }}>{t("monitors.createChannel")}</Link>
        </div>
      )}
    </fieldset>
  );
}
