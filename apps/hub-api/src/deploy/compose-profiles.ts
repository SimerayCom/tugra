/**
 * Compose profiles of an app: the one `COMPOSE_*` setting an app may give (its variable `COMPOSE_PROFILES`, as with Compose itself).
 *
 * It only turns on services of the app's OWN compose, and every service is judged whether its profile is on or not: a stored file is checked
 * whole, a repository's stack is rendered with the profiles on and that render is what is checked, locked and run. So the names go into the
 * hub's dotenv (see trustedDotenv) and every compose command of the deploy sees the same ones.
 *
 * Compose leaves a service whose profile is off alone: `up --remove-orphans` does not remove its container, `stop` and `down` do not see it.
 * That is why the lifecycle commands that end something ask for every profile (ALL_PROFILES), and a deploy of a stored file removes what an
 * earlier deploy turned on and this one no longer does, once it succeeded (profileSteps). A repository's rendered file lists only the services that are on: there
 * such a container is an ordinary orphan, and every command may ask for all profiles.
 */
import { BadRequestException } from "@nestjs/common";
import { composeMembersCmd } from "../common/compose-members";
import { parseComposeYaml } from "./compose-yaml";

export const COMPOSE_PROFILES = "COMPOSE_PROFILES";
/** What Compose accepts as a profile name. Nothing in it means anything to a dotenv file or a shell. */
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const MAX_PROFILES = 50;

/** The global option for a command that must reach every service of the file. Goes after `--env-file`: the option wins over the variable. */
export const ALL_PROFILES = "--profile '*' ";

/** The names in the variable's value: comma separated, `*` for all. [] when it is not set or empty. Throws a 400 that names the bad one. */
export function parseProfiles(value: string | null | undefined): string[] {
  const names = [...new Set((value ?? "").split(",").map((n) => n.trim()).filter(Boolean))];
  const bad = names.find((n) => n !== "*" && !PROFILE_RE.test(n));
  if (bad !== undefined) throw new BadRequestException(`${COMPOSE_PROFILES}: ${JSON.stringify(bad.slice(0, 40))} is not a profile name (letters, digits, "_", "." and "-", separated by commas)`);
  if (names.length > MAX_PROFILES) throw new BadRequestException(`${COMPOSE_PROFILES}: at most ${MAX_PROFILES} profiles`);
  return names;
}

/** `services` that have `profiles:`, by whether one of them is on. */
export function profiledServices(composeYaml: string, profiles: readonly string[]): { on: string[]; off: string[] } {
  const out = { on: [] as string[], off: [] as string[] };
  let doc: unknown;
  try {
    doc = parseComposeYaml(composeYaml);
  } catch {
    return out;
  }
  const services = (doc as { services?: unknown } | null)?.services;
  if (!services || typeof services !== "object" || Array.isArray(services)) return out;
  for (const [name, def] of Object.entries(services)) {
    const own = (def as { profiles?: unknown } | null)?.profiles;
    if (!Array.isArray(own) || own.length === 0) continue; // an empty list is no profile: always on
    (profiles.includes("*") || own.some((p) => profiles.includes(String(p))) ? out.on : out.off).push(name);
  }
  return out;
}

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** Where a stored stack keeps the profiles of its last successful deploy, and the services those turned on. */
const publishedFile = (dir: string) => `${dir}/.profiles`;
const noteFile = (dir: string) => `${dir}/.profiled`;

/**
 * For start and restart of a stored stack: the profiles of the PUBLISHED deploy win over those in the env file, which a deploy that failed has
 * already replaced. No such file (no service of it ever had a profile): the env file is read twice.
 */
export function publishedProfiles(dir: string): { pre: string; arg: string } {
  return { pre: `TUGRA_PROF=${publishedFile(dir)}; [ -f "$TUGRA_PROF" ] || TUGRA_PROF=$TUGRA_ENVF`, arg: '--env-file "$TUGRA_PROF" ' };
}

/** Put behind a container's name while a deploy runs without its service, so the name is free for the replacement. */
const ASIDE = ".tugra-off";

/** Shell function: gives the containers in $TUGRA_ASIDE their names back and starts those that ran. Safe to run twice. */
const BACK = [
  "TUGRA_ASIDE=; TUGRA_ASIDE_UP=",
  "tugra_profiles_back() {",
  "  for TUGRA_C in $TUGRA_ASIDE; do",
  `    TUGRA_N=$(docker inspect -f '{{.Name}}' "$TUGRA_C" 2>/dev/null) || continue`,
  `    TUGRA_N=\${TUGRA_N#/}`,
  `    docker rename "$TUGRA_C" "\${TUGRA_N%${ASIDE}}" >/dev/null 2>&1 || true`,
  '    case " $TUGRA_ASIDE_UP " in *" $TUGRA_C "*) ;; *) continue;; esac',
  `    docker start "$TUGRA_C" >/dev/null 2>&1 || printf 'TUGRA: the container %s of the previous deploy could not be started again\n' "\${TUGRA_N%${ASIDE}}"`,
  "  done",
  "}",
  // the same list as secretsDirPrelude's trap, which this one replaces
  "trap 'tugra_profiles_back; rm -rf $TUGRA_SEC_DIRS' EXIT INT TERM HUP",
];

/**
 * The steps of a stored compose's deploy. Nothing when no service has a profile.
 *
 * `first`, before the env file is replaced: a stack that has no published profiles yet gets an empty list.
 * `before`, right before `up`: stop the containers of the services an earlier deploy had turned on and whose profile is off now, and take their
 * name off them, so one of them never holds the name or the port its replacement needs. Only what the note names is ever touched: a container
 * that runs for another reason (a deploy hook started it as a dependency, an import left it) is not. Then note what this deploy turns on.
 * A deploy that fails after that gives them their names back and starts the ones that ran.
 * `publish`, once the deploy succeeded: its profiles are the ones start and restart use.
 * `done`, last: remove the containers that were taken aside. Their volumes stay.
 */
export function profileSteps(o: { project: string; dir: string; compose: string; profiles: readonly string[] }): { first: string[]; before: string[]; publish: string[]; done: string[] } {
  const { on, off } = profiledServices(o.compose, o.profiles);
  if (on.length + off.length === 0) return { first: [], before: [], publish: [], done: [] };
  const note = shq(noteFile(o.dir));
  const published = shq(publishedFile(o.dir));
  const words = on.map(shq).join(" ");
  const members = composeMembersCmd(o.project, { all: true, strict: true, flags: `--filter label=com.docker.compose.oneoff=False --filter label=com.docker.compose.project.working_dir=${shq(o.dir)}` });
  return {
    first: [`[ -f ${published} ] || printf '%s\n' ${COMPOSE_PROFILES}= > ${published}`],
    before: [
      ...BACK,
      `if [ -s ${note} ]; then`,
      `  TUGRA_CS=$(${members}) || { echo "TUGRA: the containers of this stack could not be listed"; exit 1; }`,
      "  for TUGRA_C in $TUGRA_CS; do",
      `    TUGRA_S=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$TUGRA_C" 2>/dev/null) || continue`,
      `    TUGRA_N=$(docker inspect -f '{{.Name}}' "$TUGRA_C" 2>/dev/null) || continue`,
      `    TUGRA_N=\${TUGRA_N#/}; TUGRA_OWN=\${TUGRA_N%${ASIDE}}`,
      ...(off.length ? [`    TUGRA_OFF=; case "$TUGRA_S" in ${off.map(shq).join("|")}) ! grep -Fxq -- "$TUGRA_S" ${note} || TUGRA_OFF=1;; esac`] : ["    TUGRA_OFF="]),
      '    if [ -z "$TUGRA_OFF" ]; then',
      // left aside by a deploy that was killed, and its service is on again: `up` must find it under its own name
      `      [ "$TUGRA_N" = "$TUGRA_OWN" ] || docker rename "$TUGRA_C" "$TUGRA_OWN" >/dev/null 2>&1 || true`,
      "      continue",
      "    fi",
      `    printf 'TUGRA: the profile of service %s is off now - its container stops, and is removed once the deploy succeeded (volumes are kept)\n' "$TUGRA_S"`,
      `    [ "$(docker inspect -f '{{.State.Running}}' "$TUGRA_C" 2>/dev/null)" != true ] || TUGRA_ASIDE_UP="$TUGRA_ASIDE_UP $TUGRA_C"`,
      '    TUGRA_ASIDE="$TUGRA_ASIDE $TUGRA_C"',
      `    docker stop "$TUGRA_C" >/dev/null 2>&1 && { [ "$TUGRA_N" != "$TUGRA_OWN" ] || docker rename "$TUGRA_C" "$TUGRA_OWN${ASIDE}" >/dev/null 2>&1; } || ! docker inspect "$TUGRA_C" >/dev/null 2>&1 || { printf 'TUGRA: the container of service %s could not be stopped\n' "$TUGRA_S"; exit 1; }`,
      "  done",
      "fi",
      // added to, not replaced: a deploy that fails half way may leave containers of both
      ...(on.length ? [`printf '%s\n' ${words} >> ${note}`] : []),
    ],
    publish: [on.length ? `printf '%s\n' ${words} > ${note}` : `rm -f ${note}`, `printf '%s\n' ${shq(`${COMPOSE_PROFILES}=${o.profiles.join(",")}`)} > ${published}`],
    done: [
      'TUGRA_GONE=$TUGRA_ASIDE; TUGRA_ASIDE=; TUGRA_ASIDE_UP=',
      "for TUGRA_C in $TUGRA_GONE; do",
      `  TUGRA_S=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$TUGRA_C" 2>/dev/null) || continue`,
      // noted again when it stays: the next deploy tries once more
      `  docker rm -f "$TUGRA_C" >/dev/null 2>&1 || ! docker inspect "$TUGRA_C" >/dev/null 2>&1 || { printf '%s\n' "$TUGRA_S" >> ${note}; printf 'TUGRA: the stopped container of service %s could not be removed; the next deploy tries again\n' "$TUGRA_S"; }`,
      "done",
    ],
  };
}
