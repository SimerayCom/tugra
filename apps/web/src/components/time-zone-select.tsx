"use client";

import { useMemo } from "react";
import { fieldStyle } from "./form";
import { listTimeZones } from "../lib/time-zone";
import { NativeSelect } from "@/components/native-controls";

/**
 * A select of every IANA time zone. The first option has the empty value and names "no choice" (the hub default for a
 * user, "not set" for the hub itself); a stored zone this browser does not list is kept as an option so it never
 * silently reads as unset.
 */
export function TimeZoneSelect({
  value,
  onChange,
  emptyLabel,
  ariaLabel,
  id,
  disabled,
}: {
  value: string;
  onChange: (zone: string) => void;
  emptyLabel: string;
  ariaLabel?: string;
  id?: string;
  disabled?: boolean;
}) {
  const zones = useMemo(() => {
    const all = listTimeZones();
    return value && !all.includes(value) ? [value, ...all] : all;
  }, [value]);
  return (
    <NativeSelect
      id={id}
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      style={{ ...fieldStyle, maxWidth: 420 }}
    >
      <option value="">{emptyLabel}</option>
      {zones.map((z) => (
        <option key={z} value={z}>{z}</option>
      ))}
    </NativeSelect>
  );
}
