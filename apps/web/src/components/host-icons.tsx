"use client";

import {
  SiAkamai, SiAlmalinux, SiAlpinelinux, SiArchlinux, SiCentos, SiContabo, SiDebian, SiDigitalocean, SiFedora, SiGooglecloud, SiHetzner, SiIonos, SiLinux, SiNetcup, SiOpensuse, SiOvh,
  SiRaspberrypi, SiRedhat, SiRockylinux, SiScaleway, SiSuse, SiUbuntu, SiUpcloud, SiVultr,
} from "@icons-pack/react-simple-icons";
import { Cloud } from "lucide-react";
import type { ComponentType } from "react";
import { useT } from "../i18n/provider";
import { providerName } from "../lib/costs";
import type { ServerView } from "../lib/types";

type Icon = ComponentType<{ size?: number; title?: string }>;

/** Distribution ids as the agent reports them. Product names, not copy. */
const OS: Record<string, { name: string; icon: Icon }> = {
  ubuntu: { name: "Ubuntu", icon: SiUbuntu },
  debian: { name: "Debian", icon: SiDebian },
  raspbian: { name: "Raspberry Pi OS", icon: SiRaspberrypi },
  fedora: { name: "Fedora", icon: SiFedora },
  centos: { name: "CentOS", icon: SiCentos },
  almalinux: { name: "AlmaLinux", icon: SiAlmalinux },
  rocky: { name: "Rocky Linux", icon: SiRockylinux },
  rhel: { name: "Red Hat Enterprise Linux", icon: SiRedhat },
  redhat: { name: "Red Hat Enterprise Linux", icon: SiRedhat },
  alpine: { name: "Alpine Linux", icon: SiAlpinelinux },
  arch: { name: "Arch Linux", icon: SiArchlinux },
  opensuse: { name: "openSUSE", icon: SiOpensuse },
  sles: { name: "SUSE Linux Enterprise", icon: SiSuse },
};

/** Providers whose logo the icon set has; the others get a cloud and their name. */
const PROVIDER: Record<string, Icon> = {
  hetzner: SiHetzner, digitalocean: SiDigitalocean, vultr: SiVultr, gcp: SiGooglecloud, ovh: SiOvh, contabo: SiContabo, linode: SiAkamai, netcup: SiNetcup, ionos: SiIonos, scaleway: SiScaleway, upcloud: SiUpcloud,
};

const own = <T,>(map: Record<string, T>, key: string): T | undefined => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined);

export function osOf(os: string | null | undefined): { name: string; icon: Icon } | null {
  const id = os?.trim().toLowerCase();
  if (!id) return null;
  return own(OS, id) ?? (id.startsWith("opensuse") ? OS.opensuse : { name: os!.trim(), icon: SiLinux });
}

/** The provider's logo, a cloud when the icon set has none. */
export const providerIcon = (runsOn: string | null | undefined): Icon => (runsOn && own(PROVIDER, runsOn)) || Cloud;

type Host = Pick<ServerView, "os" | "osVersion" | "runsOn">;

/** What the icons show, for a memoised row's comparison. */
export const hostKey = (s: Host): string => [s.os, s.osVersion, s.runsOn].join("|");

/** The server's operating system and where it runs, as two small icons that say their names. Nothing while neither is known. */
export function HostIcons({ server, size = 12 }: { server: Host; size?: number }) {
  const t = useT();
  const os = osOf(server.os);
  const provider = providerName(server.runsOn);
  if (!os && !provider) return null;
  const Provider = providerIcon(server.runsOn);
  const box = { display: "inline-flex", color: "var(--c-tx2)" } as const;
  const osLabel = os && [os.name, server.osVersion].filter(Boolean).join(" ");
  const label = provider && t("servers.runsOnProvider", { name: provider });
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, marginRight: 6, verticalAlign: "-2px", flexShrink: 0 }}>
      {os && <span role="img" aria-label={osLabel!} title={osLabel!} style={box}><os.icon size={size} title={osLabel!} /></span>}
      {provider && <span role="img" aria-label={label!} title={label!} style={box}><Provider size={size} title={label!} /></span>}
    </span>
  );
}
