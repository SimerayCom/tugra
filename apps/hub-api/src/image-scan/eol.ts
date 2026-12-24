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
};

/** The day security support ended, when it has; null while supported or when the release is not in the list. */
export function supportEnded(ecosystem: string, now: Date): string | null {
  const day = END[ecosystem];
  return day && now.getTime() > Date.parse(`${day}T23:59:59Z`) ? day : null;
}
