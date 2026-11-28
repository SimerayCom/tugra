/**
 * Which registry an image comes from, and whether a server can pull it without a login. Pure helpers plus the one read-only script the
 * check runs on a server (inside the agent, whose docker client has no stored login: exactly what a Tugra deploy without credentials sees).
 * Names, image references and fixed words only: no credential is read, printed or sent.
 */

const DOCKER_HUB = "docker.io";
const HUB_ALIASES = new Set(["docker.io", "index.docker.io", "registry-1.docker.io", "registry.hub.docker.com"]);
/** An image reference a script may name: registry/path, a tag and/or a digest. No quote, no space, no shell character. */
const IMAGE_RE = /^[a-z0-9]([a-z0-9._:/@-]{0,250})$/i;

/** The registry host of an image reference (`ghcr.io/acme/app:1` -> `ghcr.io`; `nginx`, `acme/app` -> `docker.io`). */
export function imageRegistryHost(image: string): string {
  const first = image.trim().split("/")[0] ?? "";
  const isHost = image.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  const host = isHost ? first.toLowerCase() : DOCKER_HUB;
  return HUB_ALIASES.has(host) ? DOCKER_HUB : host;
}

/** The registry host a Tugra registry record logs in to (blank = Docker Hub), comparable with {@link imageRegistryHost}. */
export function registryUrlHost(url: string | null | undefined): string {
  const raw = (url ?? "").trim().toLowerCase().replace(/^[a-z]+:\/\//, "").split("/")[0] ?? "";
  if (!raw) return DOCKER_HUB;
  return HUB_ALIASES.has(raw) ? DOCKER_HUB : raw;
}

export type PullState = "ok" | "auth" | "unknown";

export const PULL_MARK = "TUGRA_PULLCHECK";

/**
 * The read-only check: `docker manifest inspect` of each image (it reads the registry's manifest, pulls no layer) with the agent's own
 * docker client, which has no stored login. One line per image: its index, the exit code, and whether the error said the registry wants a
 * login. A reference that is not a plain image name is never put in the script.
 */
export function pullCheckScript(images: readonly string[]): string {
  const lines = ["e=$(mktemp)"];
  images.forEach((img, i) => {
    if (!IMAGE_RE.test(img)) return;
    lines.push(
      `timeout 25 docker manifest inspect '${img}' >/dev/null 2>"$e"; rc=$?; a=0; grep -qiE 'unauthorized|denied|authentication required|no basic auth' "$e" && a=1; echo "${PULL_MARK} ${i} $rc $a"`,
    );
  });
  lines.push('rm -f "$e"', "exit 0");
  return lines.join("\n");
}

/** The agent's answer to {@link pullCheckScript}, per image. A line that is missing or malformed is `unknown`, never `ok`. */
export function parsePullCheck(output: string, images: readonly string[]): Map<string, PullState> {
  const out = new Map<string, PullState>(images.map((i) => [i, "unknown" as PullState]));
  for (const line of output.split("\n")) {
    const m = new RegExp(`^${PULL_MARK} (\\d+) (\\d+) ([01])$`).exec(line.trim());
    if (!m) continue;
    const img = images[Number(m[1])];
    if (img === undefined) continue;
    out.set(img, m[2] === "0" ? "ok" : m[3] === "1" ? "auth" : "unknown");
  }
  return out;
}
