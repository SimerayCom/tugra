/** Last day a distribution release gets security updates (Debian: its LTS end). After it an image collects advisories nobody will fix. */
const END: Readonly<Record<string, string>> = {
  "Debian:9": "2022-06-30",
  "Debian:10": "2024-06-30",
  "Debian:11": "2026-08-31",
  "Debian:12": "2028-06-30",
  "Debian:13": "2030-06-30",
  "Alpine:v3.16": "2024-05-23",
  "Alpine:v3.17": "2024-11-22",
  "Alpine:v3.18": "2025-05-09",
  "Alpine:v3.19": "2025-11-01",
  "Alpine:v3.20": "2026-04-01",
  "Alpine:v3.21": "2026-11-01",
  "Alpine:v3.22": "2027-05-01",
  "Alpine:v3.23": "2027-11-01",
  "Alpine:v3.24": "2028-06-01",
  "Alpine:v3.25": "2028-11-01",
};

/** The newest release of the same distribution, when the image is on an older one; null for the newest or an unknown one. */
export function newerRelease(ecosystem: string): string | null {
  const [name, release] = ecosystem.split(":");
  const same = Object.keys(END).filter((k) => k.startsWith(`${name}:`));
  const at = same.indexOf(ecosystem);
  // the list is in release order
  return release && at >= 0 && at < same.length - 1 ? same[same.length - 1]!.slice(name!.length + 1).replace(/^v/, "") : null;
}

/** The day security support ended, when it has; null while supported or when the release is not in the list. */
export function supportEnded(ecosystem: string, now: Date): string | null {
  const day = END[ecosystem];
  return day && now.getTime() > Date.parse(`${day}T23:59:59Z`) ? day : null;
}
