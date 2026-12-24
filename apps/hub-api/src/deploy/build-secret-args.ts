import { createHmac } from "node:crypto";
import { looksSensitiveKey } from "./build-args";

/**
 * Secret build variables without build arguments.
 *
 * A build argument is written into the image's history. A variable that looks like a secret is therefore handed to the build as a
 * BuildKit secret instead: every RUN instruction of a copy of the Dockerfile mounts it as an environment variable of the same name
 * (`--mount=type=secret,id=K,env=K`), so a Dockerfile that declares `ARG K` and reads `$K` in a RUN step keeps working while neither
 * the history nor the image keeps the value.
 *
 * Where that would change what the Dockerfile does, the variable stays a build argument and the deploy log says why: the value is
 * used outside RUN (`ENV X=$K`, `FROM`, `COPY`, ...), its `ARG` has a default, the `# syntax=` line selects a frontend that may not
 * know the mount option, or the server's Docker is older than the option.
 *
 * BuildKit does not put a secret's value into the cache key. {@link secretsCacheId} goes in as one ordinary build argument, so a
 * changed secret rebuilds the steps and one app's secret-made layers are never reused by another.
 */
export const SECRETS_ID_ARG = "TUGRA_SECRETS_ID";
/** The first Docker release this is used on. Older ones keep build arguments. */
export const SECRET_ENV_MIN_DOCKER = 28;

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Names that are meant to end up in the browser bundle: not secrets whatever else they contain. */
const PUBLIC_RE = /^(NEXT_PUBLIC_|NUXT_PUBLIC_|EXPO_PUBLIC_|REACT_APP_|GATSBY_|VITE_|PUBLIC_)|PUBLISHABLE|PUBLIC_KEY/i;
/** A URL that carries a password (a database or cache connection string). */
const URL_PASSWORD_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]*:[^\s/?#@]+@/i;
const KEY_SUFFIX_RE = /(^|_)(APP|ENCRYPTION|SIGNING|MASTER|SESSION|JWT)_KEY$|(_PASS|_PWD)$/i;

export function isSecretBuildVar(key: string, value: string): boolean {
  if (!KEY_RE.test(key) || key === SECRETS_ID_ARG) return false;
  if (URL_PASSWORD_RE.test(value)) return true;
  if (PUBLIC_RE.test(key)) return false;
  return looksSensitiveKey(key) || KEY_SUFFIX_RE.test(key);
}

/**
 * A stable id of the secret values, keyed with a salt only the hub can make (so the id in the image history says nothing about the
 * values). Without a salt the id is `fallback`, which differs per deploy: no reuse rather than a guessable id.
 */
export function secretsCacheId(salt: string | null | undefined, secrets: Record<string, string>, fallback: string): string {
  if (!salt) return fallback;
  const entries = Object.keys(secrets).sort().map((k) => [k, secrets[k]]);
  return createHmac("sha256", salt).update(JSON.stringify(entries)).digest("hex").slice(0, 32);
}

/**
 * Reads the Dockerfile twice. First pass: which secret variables have to stay build arguments (`why`). Second pass: write the copy,
 * with `ARG` after every FROM for the plain and the kept ones and the secret mounts on every RUN for the moved ones. Continuation
 * lines and heredocs are followed so that only real instructions are touched. POSIX awk (the agent image has no gawk).
 */
const AWK = String.raw`
function scan(s,   i, k) {
  for (i = 1; i <= nc; i++) { k = cand[i]; if (!(k in why) && match(s, "[$][{]?" k "([^A-Za-z0-9_]|$)")) why[k] = "the Dockerfile uses it in " instr " (line " FNR ")" }
}
function defaults(s,   i, k) {
  for (i = 1; i <= nc; i++) { k = cand[i]; if (!(k in why) && match(s, "(^|[ \t])" k "=")) why[k] = "its ARG has a default value (line " FNR ")" }
}
function heredocs(s,   w) {
  gsub(/<<</, " ", s)
  while (match(s, /(^|[ \t])<<-?["']?[A-Za-z_][A-Za-z0-9_]*["']?/)) {
    w = substr(s, RSTART, RLENGTH); s = substr(s, RSTART + RLENGTH)
    sub(/^[ \t]*<</, "", w)
    nh++; strip[nh] = sub(/^-/, "", w); gsub(/["']/, "", w); term[nh] = w
  }
}
function outside() { return instr ~ /^(ENV|ARG|FROM|COPY|ADD|LABEL|WORKDIR|USER|EXPOSE|VOLUME|STOPSIGNAL|ONBUILD)$/ }
BEGIN { nc = split(C, cand, " "); np = split(P, plain, " "); if (OK != "1") all = "this Docker is older than the secret mount option" }
FNR == 1 {
  pass++; cont = 0; nh = 0; hh = 1; instr = ""; top = 1
  if (pass == 2) for (i = 1; i <= nc; i++) { k = cand[i]; if (all != "") why[k] = all; if (k in why) print k " " why[k] >> KEEP; else mounts = mounts " --mount=type=secret,id=" k ",env=" k }
}
{
  line = $0; sub(/\r$/, "", line)
  if (top) {
    if (match(line, /^#[ \t]*[A-Za-z]+[ \t]*=/)) {
      d = tolower(line); v = line; sub(/^[^=]*=[ \t]*/, "", v); sub(/[ \t]+$/, "", v)
      if (d ~ /^#[ \t]*syntax[ \t]*=/ && v !~ /^(docker\.io\/)?docker\/dockerfile(:(latest|labs|1(-labs)?|1\.[1-9][0-9](\.[0-9]+)?(-labs)?))?(@sha256:[a-f0-9]+)?$/) all = "its # syntax line selects a frontend that may not know secret mounts"
      if (d ~ /^#[ \t]*escape[ \t]*=/ && v != "\\") all = "it changes the escape character"
    } else top = 0
  }
  if (hh <= nh) {
    t = line; if (strip[hh]) sub(/^\t+/, "", t)
    if (t == term[hh]) { hh++; if (hh > nh) { nh = 0; hh = 1 } } else if (pass == 1 && instr != "RUN") scan(line)
    if (pass == 2) print
    next
  }
  if (cont) {
    if (line !~ /^[ \t]*#/) {
      if (pass == 1 && outside()) scan(line)
      if (pass == 1 && instr == "ARG") defaults(line)
      if (instr ~ /^(RUN|COPY|ADD)$/) heredocs(line)
      cont = (line ~ /\\[ \t]*$/)
    }
    if (pass == 2) print
    next
  }
  if (line ~ /^[ \t]*(#|$)/) { if (pass == 2) print; next }
  t = line; sub(/^[ \t]+/, "", t); match(t, /^[A-Za-z]+/); instr = toupper(substr(t, 1, RLENGTH)); rest = substr(t, RLENGTH + 1)
  if (pass == 1 && outside()) scan(rest)
  if (pass == 1 && instr == "ARG") defaults(rest)
  if (instr ~ /^(RUN|COPY|ADD)$/) heredocs(rest)
  cont = (line ~ /\\[ \t]*$/)
  if (pass == 2) {
    if (instr == "RUN" && mounts != "") print "RUN" mounts rest; else print
    if (instr == "FROM" && (ONE != "1" || stages++ == 0)) {
      for (i = 1; i <= np; i++) print "ARG " plain[i]
      for (i = 1; i <= nc; i++) if (cand[i] in why) print "ARG " cand[i]
    }
  }
}
`;

const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** What the build command takes for the secret variables: the array the steps below fill (nothing when it is empty). */
export const SECRET_ARG_FLAGS = '${TUGRA_BX[@]+"${TUGRA_BX[@]}"} ';

/**
 * Steps that write `out` from the Dockerfile `src` and fill `TUGRA_BX` with one `--secret` (or, for a kept variable, `--build-arg`)
 * per entry of `secrets`. Needs the private directory `$sd`. Messages carry names only. `firstStageOnly`: a variable that has to stay an
 * argument is declared in the first stage alone (a later one that does not use it would keep its value in the history of the final image).
 */
export function secretMountSteps(src: string, out: string, plainKeys: string[], secrets: Record<string, string>, opts: { firstStageOnly?: boolean } = {}): string[] {
  const plain = plainKeys.filter((k) => KEY_RE.test(k));
  const keys = Object.keys(secrets).filter((k) => KEY_RE.test(k));
  return [
    `if [ -L ${shq(src)} ]; then echo "TUGRA: the Dockerfile is a symlink - refusing to read it"; exit 1; fi`,
    `if [ ! -f ${shq(src)} ]; then echo "TUGRA: Dockerfile not found"; exit 1; fi`,
    `rm -f ${shq(out)}`,
    `TUGRA_SM=0; TUGRA_DV=$(docker version --format '{{.Server.Version}}' 2>/dev/null || true); TUGRA_DM=\${TUGRA_DV%%.*}; case "$TUGRA_DM" in ''|*[!0-9]*) ;; *) [ "$TUGRA_DM" -ge ${SECRET_ENV_MIN_DOCKER} ] && TUGRA_SM=1 ;; esac`,
    ': > "$sd/keep"',
    `( umask 077; awk -v C=${shq(keys.join(" "))} -v P=${shq(plain.join(" "))} -v OK="$TUGRA_SM"${opts.firstStageOnly ? " -v ONE=1" : ""} -v KEEP="$sd/keep" ${shq(AWK)} ${shq(src)} ${shq(src)} > ${shq(out)} )`,
    "TUGRA_BX=()",
    ...keys.flatMap((k) => [
      `printf %s ${shq(Buffer.from(secrets[k], "utf8").toString("base64"))} | base64 -d > "$sd/ba_${k}"; chmod 600 "$sd/ba_${k}"`,
      `if TUGRA_WHY=$(grep "^${k} " "$sd/keep"); then TUGRA_BX+=(--build-arg ${shq(`${k}=${secrets[k]}`)}); echo "TUGRA: WARNING - ${k} stays a build argument and is written into the image history: \${TUGRA_WHY#${k} }"; else TUGRA_BX+=(--secret "id=${k},src=$sd/ba_${k}"); echo "TUGRA: ${k} is passed as a build secret (not written into the image history)"; fi`,
    ]),
    ...(plain.length ? [`echo ${shq(`TUGRA: declared ${plain.length} build argument(s) in every stage of the Dockerfile: ${plain.join(", ")}`)}`] : []),
  ];
}
