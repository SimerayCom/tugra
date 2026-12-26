/**
 * Images on a server that another project got with its own registry login, or pushed. Docker keeps one image store: whoever names such an
 * image gets the copy on the server, and the registry is not asked whether that app may have it. So for these repositories the copy
 * counts only when the registry serves the image to THIS app, or when what this app runs already is that very image (a registry that is
 * down then does not stop its deploys). Everything else keeps the rule of image-fallback.ts.
 */
import type { CryptoService } from "../crypto/crypto.service";
import type { PrismaService } from "../prisma/prisma.service";
import { loadVariableLayers } from "../shared-variables/variable-layers";
import { composeMembersCmd } from "../common/compose-members";
import { interpolateScalar } from "./compose-interpolate";
import { parseComposeYaml } from "./compose-yaml";
import { normalizeImageRef } from "./owned-image";

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** The repository of a reference, one spelling per repository (`nginx`, `org/app`, `ghcr.io/org/app`); null when it is not plain text. */
export function imageRepo(ref: string): string | null {
  const r = normalizeImageRef(ref);
  const at = r.search(/[@$]/); // a tag or digest may be a variable: `ghcr.io/org/app:${TAG:-1}`
  const plain = at === -1 ? r : r.slice(0, at);
  const slash = plain.lastIndexOf("/");
  const colon = plain.indexOf(":", slash + 1);
  const repo = colon === -1 ? plain : plain.slice(0, colon);
  if (at !== -1 && r[at] === "$" && colon === -1) return null; // the name itself is a variable
  return /^[a-z0-9][a-z0-9._:-]*(\/[a-z0-9][a-z0-9._-]*)*$/.test(repo) ? repo : null;
}

/** The registry host of a repository as imageRepo() writes it ("" is Docker Hub), told from a namespace the way Docker does. */
export function repoHost(repo: string): string {
  const first = repo.split("/")[0];
  return repo.includes("/") && (/[.:]/.test(first) || first === "localhost") ? first : "";
}

function composeImageRefs(text: string | null): string[] {
  try {
    const services = (parseComposeYaml(text ?? "") as { services?: Record<string, { image?: unknown } | null> } | null)?.services ?? {};
    return Object.values(services).flatMap((s) => (typeof s?.image === "string" ? [s.image] : []));
  } catch {
    return [];
  }
}

type ForeignRepoDb = Pick<PrismaService, "application" | "sharedVariable" | "projectVariable" | "environmentVariable">;

/** What a deploy of the app would put in its compose file, without database links and secret stores: team, project, environment, app. An unreadable value is left out. */
export async function ownVariables(prisma: ForeignRepoDb, crypto: Pick<CryptoService, "decrypt">, app: { teamId: string; environmentId: string; isPreview: boolean; parentAppId: string | null; env: unknown; envEnc: string | null }): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const layers = await loadVariableLayers(prisma, app);
  for (const v of [...layers.team, ...layers.project, ...layers.environment]) {
    try {
      out[v.key] = crypto.decrypt(v.valueEnc);
    } catch {
      delete out[v.key];
    }
  }
  try {
    return { ...out, ...((app.envEnc ? JSON.parse(crypto.decrypt(app.envEnc)) : (app.env ?? {})) as Record<string, string>) };
  } catch {
    return out;
  }
}

function resolveRefs(refs: string[], env: Record<string, string>): string[] {
  return refs.flatMap((r) => {
    try {
      return [interpolateScalar(r, env)];
    } catch {
      return []; // a required variable that is not set: that app cannot deploy with it either
    }
  });
}

/**
 * The repositories apps of OTHER projects use a registry login for or push to, on any server of the hub (an app may have moved and left its
 * images behind). Docker Hub's official images (`nginx`) are everybody's and never listed.
 */
export async function loadForeignRepos(prisma: ForeignRepoDb, crypto: Pick<CryptoService, "decrypt">, own: { environmentId: string }): Promise<string[]> {
  const apps = await prisma.application.findMany({
    where: {
      environment: { project: { environments: { none: { id: own.environmentId } } } },
      OR: [{ registryAuthEnc: { not: null } }, { pushToRegistry: true, registryId: { not: null } }],
    },
    select: {
      id: true, image: true, composeFile: true, registryAuthEnc: true, pushToRegistry: true, pushImageName: true, registry: { select: { url: true, imagePrefix: true, username: true } },
      teamId: true, environmentId: true, isPreview: true, parentAppId: true, env: true, envEnc: true,
    },
  });
  const refs: string[] = [];
  for (const a of apps) {
    if (a.registryAuthEnc) {
      const named = composeImageRefs(a.composeFile);
      refs.push(a.image ?? "", ...named);
      // `${REGISTRY}/app`: the repository is known only with the variables of that app
      const open = named.filter((r) => r.includes("$") && !imageRepo(r));
      if (open.length) refs.push(...resolveRefs(open, await ownVariables(prisma, crypto, a)));
    }
    if (a.pushToRegistry && a.registry) refs.push(pushedRepo(a.registry, a));
  }
  const repos = refs.map(imageRepo).filter((r): r is string => !!r && r.includes("/"));
  return [...new Set(repos)].sort();
}

/** The repository of registryImageRef (deploy-script.ts), without its import. */
function pushedRepo(reg: { url: string | null; imagePrefix: string | null; username: string }, app: { id: string; pushImageName: string | null }): string {
  const trim = (s: string) => s.replace(/\/+$/, "");
  return [trim(reg.url ?? ""), trim(reg.imagePrefix || reg.username), app.pushImageName || `tugra_${app.id}`].filter(Boolean).join("/");
}

/** Said when the registry does not serve the image to the app and the copy on the server may be another project's. */
export const IMAGE_NOT_YOURS_FMT = `TUGRA_IMAGE_UNAVAILABLE: the image "%s" could not be downloaded with the registry login of this app. Another project uses a login for it, so a copy on this server is not used. Add a registry login that can read the image, or choose another image.\\n`;

export function isForeignPrivate(ref: string, repos: readonly string[] | null | undefined): boolean {
  const repo = imageRepo(ref);
  return !!repos?.length && repo !== null && repos.includes(repo);
}

/**
 * Shell test: the registry serves the image to the login in use (`$DOCKER_CONFIG`). `word` is the reference as a shell word. For a tag `docker pull`
 * asks the registry, but one with a digest that is already on the server may be answered from the server's own store: there the engine's registry
 * lookup, which always asks, comes first. Anything that keeps the question from being asked counts as "no".
 */
export function registryPull(word: string, out = " >/dev/null", quiet = true): string {
  return [
    `( case ${word} in *@*)`,
    `  TUGRA_H=${word}; TUGRA_H=\${TUGRA_H%%/*}; case "$TUGRA_H" in docker.io|index.docker.io|registry-1.docker.io) TUGRA_H=https://index.docker.io/v1/;; localhost|*.*|*:*) ;; *) TUGRA_H=https://index.docker.io/v1/;; esac`,
    `  case ${word} in */*) ;; *) TUGRA_H=https://index.docker.io/v1/;; esac`,
    `  TUGRA_A=$(jq -r --arg h "$TUGRA_H" '(.auths[$h].auth // "") | if . == "" then {} else (@base64d | index(":") as $i | {username: .[:$i], password: .[$i + 1:], serveraddress: $h}) end | @base64 | gsub("[+]"; "-") | gsub("/"; "_")' "\${DOCKER_CONFIG:-$HOME/.docker}/config.json" 2>/dev/null) || TUGRA_A=""`,
    `  printf 'X-Registry-Auth: %s\\n' "\${TUGRA_A:-e30=}" | curl -sf -o /dev/null --max-time 60 --unix-socket /var/run/docker.sock -H @- "http://docker/distribution/"${word}/json || exit 1;;`,
    `esac; docker pull ${quiet ? "-q " : ""}${word}${out} )`,
  ].join("\n");
}

/** Shell test: the image `ref` names now is one of the app's own versions, or what its container runs (an app taken over has no version yet). */
export function appHasImage(appId: string, ref: string): string {
  const own = shq(`tugra_${appId}`);
  return `{ TUGRA_ID=$(docker image inspect -f '{{.Id}}' ${shq(ref)} 2>/dev/null) && { docker images --no-trunc -q ${own}; docker inspect -f '{{.Image}}' ${own} 2>/dev/null || true; } | grep -qxF "$TUGRA_ID"; }`;
}

/** Shell test: the container `name` was made from the image `ref` names now. */
export function containerHasImage(name: string, ref: string): string {
  return `{ TUGRA_ID=$(docker image inspect -f '{{.Id}}' ${shq(ref)} 2>/dev/null) && [ "$(docker inspect -f '{{.Image}}' ${shq(name)} 2>/dev/null)" = "$TUGRA_ID" ]; }`;
}

/** `$TUGRA_R` = the repository of `$TUGRA_I` in one spelling, as imageRepo() writes it. */
export function shellImageRepo(): string[] {
  return [
    "  TUGRA_R=${TUGRA_I%%@*}; case ${TUGRA_R##*/} in *:*) TUGRA_R=${TUGRA_R%:*};; esac",
    "  TUGRA_R=${TUGRA_R#index.docker.io/}; TUGRA_R=${TUGRA_R#registry-1.docker.io/}; TUGRA_R=${TUGRA_R#docker.io/}; TUGRA_R=${TUGRA_R#library/}",
  ];
}

/** Lines for the loop over the images of a stack (`$TUGRA_I`): one of `repos` that the stack does not run yet is asked of the registry. `login`
 *  (registryLoginPrelude) is for a script that has not logged in: it holds for that question only. */
export function foreignStackImageSteps(project: string, repos: readonly string[] | null | undefined, login: string[] = []): string[] {
  if (!repos?.length) return [];
  return [
    ...shellImageRepo(),
    `  case "$TUGRA_R" in ${repos.map(shq).join("|")})`,
    `    TUGRA_ID=$(docker image inspect -f '{{.Id}}' "$TUGRA_I" 2>/dev/null) || TUGRA_ID=none`,
    `    if ! { ${composeMembersCmd(project, { all: true })} | while read -r TUGRA_N; do docker inspect -f '{{.Image}}' "$TUGRA_N" 2>/dev/null; done | grep -qxF "$TUGRA_ID"; } && ! ${login.length ? `( ${['TUGRA_SEC_DIRS=""', ...login, registryPull('"$TUGRA_I"')].join(" &&\n")} )` : registryPull('"$TUGRA_I"')}; then printf '${IMAGE_NOT_YOURS_FMT}' "$TUGRA_I"; exit 1; fi;;`,
    "  esac",
  ];
}
