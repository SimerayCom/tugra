"use client";

import { useState, type ReactNode } from "react";
import { iconKeyForImage, isResourceIconKey } from "@tugra/shared/dist/resource-icons";
import { TemplateLogo } from "../lib/template-icons";

/**
 * One icon for any resource row (app, database, service, container). The first source that applies wins:
 * an uploaded icon, the icon the user picked, the site's favicon (apps with a domain), the brand of the
 * image it runs, the catalog/engine brand, then `fallback`. Image sources that fail to load (404, a broken file)
 * fall through to the next one. Fixed width and height and lazy loading, so a list never shifts while icons arrive.
 */
export function ResourceIcon({
  iconUrl,
  iconKey,
  faviconUrl,
  image,
  brand,
  name,
  size = 20,
  fallback,
}: {
  /** Same-origin URL of an uploaded icon. */
  iconUrl?: string | null;
  /** Key picked from the shared icon set. */
  iconKey?: string | null;
  /** Same-origin URL of the site's favicon (served by the hub). */
  faviconUrl?: string | null;
  /** Container image reference; its brand is used when it names a known one. */
  image?: string | null;
  /** Catalog or engine logo, used when the image says nothing. */
  brand?: { logo?: string; slug: string } | null;
  name?: string;
  size?: number;
  fallback: ReactNode;
}) {
  // Track the URLs that failed or loaded (not booleans), so a later upload, a new ?v=, is tried again.
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(() => new Set());
  const radius = Math.max(3, Math.round(size / 6));
  // What can be drawn right away, without the network: the picked icon, the image's brand, the catalog brand, else the fallback.
  const byImage = iconKeyForImage(image);
  const local = isResourceIconKey(iconKey) ? (
    <TemplateLogo key={iconKey} slug={iconKey} name={name} size={size} />
  ) : byImage ? (
    <TemplateLogo key={byImage} slug={byImage} name={name} size={size} />
  ) : brand ? (
    <TemplateLogo logo={brand.logo} slug={brand.slug} name={name} size={size} />
  ) : (
    <>{fallback}</>
  );
  // An image from the network (an upload; a site favicon when no icon was picked) loads over the local icon and replaces it only once
  // it has arrived: a slow or missing favicon never leaves an empty square, and one that fails leaves the local icon where it is.
  const remote = iconUrl && !failed.has(iconUrl) ? iconUrl : !isResourceIconKey(iconKey) && faviconUrl && !failed.has(faviconUrl) ? faviconUrl : null;
  if (!remote) return local;
  const ready = loaded.has(remote);
  return (
    <span style={{ position: "relative", display: "inline-block", width: size, height: size, flexShrink: 0, lineHeight: 0 }}>
      {!ready && <span style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>{local}</span>}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        key={remote}
        src={remote}
        alt=""
        aria-hidden
        width={size}
        height={size}
        loading="lazy"
        decoding="async"
        data-ready={ready ? "1" : "0"}
        onLoad={() => setLoaded((p) => new Set(p).add(remote))}
        onError={() => setFailed((p) => new Set(p).add(remote))}
        style={{ position: "absolute", inset: 0, width: size, height: size, borderRadius: radius, objectFit: "cover", display: "block", opacity: ready ? 1 : 0 }}
      />
    </span>
  );
}

/** Up to two letters of a name: the first of its first two words ("simeray-api" → "SA"), or its first two letters. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/[\s\-_.]+/).filter(Boolean);
  const two = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "").slice(0, 2);
  return two.toUpperCase() || "?";
}

/** A stable number for a name (kept for callers that group by it). */
export function hueOf(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 360;
  return h;
}

/** An icon drawn on the spot from a name: its initials on a quiet neutral tile, so a real icon stands out next to it. Never waits for the network. */
export function InitialsIcon({ name, size = 20 }: { name: string; size?: number }) {
  return (
    <span
      aria-hidden
      data-testid="initials-icon"
      style={{
        width: size,
        height: size,
        borderRadius: Math.max(3, Math.round(size / 6)),
        // Two readable letters fill a small icon, so it goes without the tile.
        background: size < 26 ? undefined : "rgba(127, 127, 127, 0.14)",
        border: size < 26 ? undefined : "1px solid var(--c-bd, rgba(127, 127, 127, 0.28))",
        color: "var(--c-tx2, #8a8f98)",
        boxSizing: "border-box",
        fontSize: Math.max(12, Math.round(size * 0.42)),
        fontWeight: 600,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        lineHeight: 1,
        letterSpacing: 0,
      }}
    >
      {initialsOf(name)}
    </span>
  );
}
