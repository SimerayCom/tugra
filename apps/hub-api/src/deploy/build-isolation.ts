import { createHmac } from "node:crypto";
import { IMAGE_NOT_YOURS_FMT, registryPull, repoHost, shellImageRepo, usedImageSteps, type UsedImageApp } from "./private-images";

/**
 * What a build may read of other apps on the same server.
 *
 * Every app's image stands in the server's one image store, and `FROM` / `COPY --from` / `RUN --mount=from=` find an image there by its
 * name. BuildKit also keeps one set of cache mounts per builder, found by the id the Dockerfile gives. So each build gets
 *   - a source policy (`docker build` and `docker compose build` read the file named by EXPERIMENTAL_BUILDKIT_SOURCE_POLICY): images under
 *     the names Tugra gives are refused, except the app's own. A policy file that is missing or unreadable fails the build;
 *   - its own namespace for cache mounts (`BUILDKIT_CACHE_MOUNT_NS`, a build argument BuildKit itself reads; the last one given wins and
 *     an `ARG` in the Dockerfile does not change it).
 * Images another project has a registry login for (private-images.ts) are refused too; one that the registry serves to this app is
 * then allowed by its exact name (see privateImageBuild).
 * `pack` reads no policy: its builder is fixed, and the buildpacks a repository names by image are checked before it (buildpackImageSteps).
 * Not covered: a build frontend other than Docker's own (`# syntax=`, `BUILDKIT_SYNTAX`), and the cache keys that Nixpacks, Railpack and
 * buildpacks set.
 */
function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

const image = (action: "DENY" | "ALLOW", name: string) => ({ action, selector: { identifier: `docker-image://${name}`, matchType: "WILDCARD" } });

/** A repository as a policy names it, with Docker Hub's name written out. */
const policyName = (r: string): string => (repoHost(r) ? r : `docker.io/${r}`);
/** Stands for a repository in the text buildPolicyWriteSteps takes apart. */
const REPO_SLOT = "tugra.invalid/repo";

/** The policy text. The last rule that matches decides, so the app's own names come after the refusals. The names of `foreignOwnedImage`,
 *  and `tugra_...` in any registry. */
export function buildSourcePolicy(appId: string, foreignRepos: readonly string[] = []): string {
  if (!/^[A-Za-z0-9_]+$/.test(appId)) throw new Error("build source policy: unexpected app id");
  return JSON.stringify({
    rules: [
      // `docker.io/library/tugra_<id>:<version>`, and the same name under the registry the team pushes to (registryImageRef)
      image("DENY", "*/tugra_*"),
      image("DENY", "localhost/tugra-exact/*"),
      ...foreignRepos.map(policyName).flatMap((r) => [image("DENY", `${r}:*`), image("DENY", `${r}@*`)]),
      // `tugra_<id>-<service>` is what compose names an image a stack builds
      ...["*/tugra_", "localhost/tugra-exact/app-"].flatMap((own) => [`${own}${appId}:*`, `${own}${appId}@*`, `${own}${appId}-*`]).map((n) => image("ALLOW", n)),
    ],
  });
}

/** Write the policy to `path` (a folder only the agent writes); a link left there is replaced, not followed. */
export function buildPolicyWriteSteps(appId: string, path: string, foreignRepos?: readonly string[]): string[] {
  const out = shq(path);
  if (!foreignRepos?.length) return [`rm -f ${out}`, `printf %s ${shq(buildSourcePolicy(appId))} > ${out}`];
  // the text of buildSourcePolicy with these repositories; each name stands here once, the list may be long and a script has a limit
  const [head, one, tail] = buildSourcePolicy(appId, [REPO_SLOT]).split(new RegExp(`(\\{[^{}]*\\{[^{}]*${REPO_SLOT}:.*${REPO_SLOT}@[^{}]*\\}\\},)`));
  const rule = one.replaceAll(REPO_SLOT, "%s");
  return [
    `rm -f ${out}`,
    `{ printf %s ${shq(head)}; for TUGRA_R in ${foreignRepos.map((r) => shq(policyName(r))).join(" ")}; do printf ${shq(rule)} "$TUGRA_R" "$TUGRA_R"; done; printf %s ${shq(tail)}; } > ${out}`,
  ];
}

/** Builds of one deploy that may each stop at another private image. */
const PRIVATE_IMAGE_ROUNDS = 50;

/**
 * One build command, as it is when there is no foreign repository. Otherwise the policy refuses those; when the policy stopped the build, each
 * image it names is pulled with the app's own login (`login`: registryLoginPrelude, in a subshell so that the build's `$sd` stays its own), and
 * only one the registry served is then allowed, by its exact name, for the next run. The refusal of everything else stays, so neither what a
 * build prints nor a build frontend of its own can read the server's copy. The exit code is that of the last run.
 *
 * `used`: the app, when it has a registry login. What the build then took from private repositories is said after it (usedImageSteps), read from
 * the lines BuildKit writes for every image it looks up; an app without a login keeps the plain command.
 */
export function privateImageBuild(cmd: string, o: { appId: string; policy: string; foreignRepos?: readonly string[]; login?: string[]; used?: UsedImageApp }): string {
  const log = shq(`${o.policy}.log`);
  const said = usedImageSteps(o.used, `LC_ALL=C sed -nE 's/^#[0-9]+ \\[[^]]*\\] load metadata for ([^[:space:]]+).*$/\\1/p' ${log}`);
  const logged = `( { ${cmd}; } 2>&1 | tee ${log}; exit "\${PIPESTATUS[0]}" )`; // the build's own exit code: a log that cannot be written fails no build
  if (!o.foreignRepos?.length) {
    if (!said.length) return cmd;
    return ["{ TUGRA_RC=0", `${logged} || TUGRA_RC=$?`, ...said, `rm -f ${log}; ( exit "$TUGRA_RC" ); }`].join("\n");
  }
  return [
    `{ TUGRA_OKS=""; TUGRA_RULES=""; TUGRA_N=0; TUGRA_BASE=$(cat ${shq(o.policy)})`,
    "while :; do",
    "TUGRA_RC=0",
    `${logged} || TUGRA_RC=$?`,
    `if [ "$TUGRA_RC" = 0 ] || [ "$TUGRA_N" -ge ${PRIVATE_IMAGE_ROUNDS} ]; then break; fi`,
    'TUGRA_N=$((TUGRA_N + 1)); TUGRA_NEW=""',
    `for TUGRA_I in $(grep -F 'due to policy' ${log} | grep -oE 'docker-image://[A-Za-z0-9._/:@-]+' | sort -u | head -n 20); do`,
    "  TUGRA_I=${TUGRA_I#docker-image://}",
    `  case " $TUGRA_OKS " in *" $TUGRA_I "*) continue;; esac`,
    ...shellImageRepo(),
    `  case "$TUGRA_R" in ${o.foreignRepos.map(shq).join("|")}) ;; *) continue;; esac`,
    `  if ${askRegistry(o.login)}; then`,
    '    TUGRA_NEW=1; TUGRA_OKS="$TUGRA_OKS $TUGRA_I"',
    `    for TUGRA_J in "$TUGRA_I" "$TUGRA_I@*"; do TUGRA_RULES="$TUGRA_RULES,{\\"action\\":\\"ALLOW\\",\\"selector\\":{\\"identifier\\":\\"docker-image://$TUGRA_J\\",\\"matchType\\":\\"WILDCARD\\"}}"; done`,
    `  else printf '${IMAGE_NOT_YOURS_FMT}' "$TUGRA_I"; fi`,
    "done",
    '[ -n "$TUGRA_NEW" ] || break',
    `echo "TUGRA: the registry serves the private image to this app; building again with it"`,
    `rm -f ${shq(o.policy)}; printf '%s%s]}' "\${TUGRA_BASE%]*}" "$TUGRA_RULES" > ${shq(o.policy)}`,
    "done",
    ...said,
    `rm -f ${log}; ( exit "$TUGRA_RC" ); }`,
  ].join("\n");
}

/** Shell test: the registry serves `$TUGRA_I` to the app's login, which holds for this question only. */
const askRegistry = (login?: string[]) => `( ${[...(login?.length ? ['TUGRA_SEC_DIRS=""', ...login] : []), registryPull('"$TUGRA_I"')].join(" &&\n")} )`;

/** awk: the text of a TOML file with strings that break over lines joined, then the same with characters that are written as escapes. */
const TOML_AWK = [
  'BEGIN { RS = "\\001"; H = "0123456789abcdef" }',
  "{ gsub(/\\\\[ \\t\\r]*\\n[ \\t\\r\\n]*/, \"\"); print; n = split($0, a, /\\\\/); out = a[1];",
  "for (i = 2; i <= n; i++) { if (match(a[i], /^(u00|U000000|x)[0-9A-Fa-f][0-9A-Fa-f]/)) {",
  "h = tolower(substr(a[i], RLENGTH - 1, 2)); c = (index(H, substr(h, 1, 1)) - 1) * 16 + index(H, substr(h, 2, 1)) - 1;",
  'out = out (c < 32 ? " " : sprintf("%c", c)) substr(a[i], RLENGTH + 1) } else out = out "\\\\" a[i] } print out }',
].join(" ");

/**
 * awk: for every string of a TOML file, the `package.toml` in the folder it names, the way Go's `filepath.Join` spells it (`x/../y` is `y`).
 * The same for every `id` joined by `@` with every `version` of the file: `pack` looks that up as a folder too, and which table a dotted key
 * ends up in is the parser's business. Keys are matched like Go does, in any case. One per line, for `printf %b`: a backslash and a line
 * break in a name are written as `\0134` and `\0012`. `!`: too much to join.
 */
const TOML_FOLDERS_AWK = String.raw`BEGIN { RS = "\001"; H = "0123456789abcdef"; split("b 8 t 9 n 10 f 12 r 13 e 27", E, " "); for (k = 1; k < 12; k += 2) C[E[k]] = E[k + 1] + 0 }
function code(n) {
  if (n < 1) return ""
  if (n < 128) return sprintf("%c", n)
  if (n < 2048) return sprintf("%c%c", 192 + int(n / 64), 128 + n % 64)
  if (n < 65536) return sprintf("%c%c%c", 224 + int(n / 4096), 128 + int(n / 64) % 64, 128 + n % 64)
  return sprintf("%c%c%c%c", 240 + int(n / 262144) % 8, 128 + int(n / 4096) % 64, 128 + int(n / 64) % 64, 128 + n % 64)
}
function enc(t, by, as,   a, m, k, o) { m = split(t, a, by); o = a[1]; for (k = 2; k <= m; k++) o = o as a[k]; return o }
function folder(t,   a, m, k, st, top, abs, o) {
  if (t == "") return
  abs = substr(t, 1, 1) == "/"; m = split(t, a, "[/]"); top = 0
  for (k = 1; k <= m; k++) {
    if (a[k] == "..") { if (top > 0 && st[top] != "..") top--; else if (!abs) st[++top] = ".." } else if (a[k] != "" && a[k] != ".") st[++top] = a[k]
  }
  if (top > 4096) return
  o = abs ? "" : "."; for (k = 1; k <= top; k++) o = o "/" st[k]
  if (length(o) < 4200) print enc(enc(o, "[\\\\]", "\\0134"), "[\n]", "\\0012") "/package.toml"
}
function versions(   a, b, w, x) {
  for (a in I) w += NV * (length(a) + 20); for (b in V) x += NI * (length(b) + 20)
  if (w + x > 20000000) print "!"; else for (a in I) for (b in V) folder(a "@" b)
}
{
  n = length($0); i = 1; word = key = ""; fresh = 1
  while (i <= n) {
    q = substr($0, i, 1)
    if (q == "#") { while (i <= n && substr($0, i, 1) != "\n") i++; continue }
    if (q != "\"" && q != "\047") {
      if (q == "=") { key = tolower(word); gsub(/\305\277/, "s", key); word = ""; fresh = 1 }
      else if (q ~ /[A-Za-z0-9_-]/) { word = fresh ? q : word q; fresh = 0 } else fresh = 1
      i++; continue
    }
    fresh = 1; ml = (substr($0, i, 3) == q q q); i += ml ? 3 : 1
    if (ml) { if (substr($0, i, 2) == "\r\n") i += 2; else if (substr($0, i, 1) == "\n") i++ }
    t = ""; from = i
    while (i <= n) {
      c = substr($0, i, 1)
      if (c == q) {
        if (!ml) { t = t substr($0, from, i - from); i++; break }
        r = 1; while (r < 5 && substr($0, i + r, 1) == q) r++
        if (r < 3) { i += r; continue }
        t = t substr($0, from, i - from + r - 3); i += r; break
      }
      if (!ml && c == "\n") break
      if (q == "\"" && c == "\\") {
        t = t substr($0, from, i - from); e = substr($0, i + 1, 1); j = i + 2
        if (ml && (e == " " || e == "\t" || e == "\r" || e == "\n")) { while ((d = substr($0, j, 1)) == " " || d == "\t" || d == "\r" || d == "\n") j++ }
        else if (e == "x" || e == "u" || e == "U") {
          w = e == "x" ? 2 : e == "u" ? 4 : 8; h = tolower(substr($0, j, w)); v = 0
          for (k = 1; k <= w; k++) v = v * 16 + index(H, substr(h, k, 1)) - 1
          t = t code(v); j += w
        } else t = t (e in C ? sprintf("%c", C[e]) : e)
        i = from = j; continue
      }
      i++
    }
    folder(t); word = length(t) < 40 ? t : ""
    if (key == "id" && !(t in I)) { I[t]; NI++ } else if (key == "version" && !(t in V)) { V[t]; NV++ }
  }
  versions()
}`;

/**
 * A repository's `project.toml` may name buildpacks by image, also through the `package.toml` of a buildpack in a folder. Whatever in those
 * files reads as one of `foreignRepos` is asked of the registry with the app's own login. `file` is a shell word. Runs in the directory
 * `pack` runs in, which looks a folder up from there. `used` as in privateImageBuild: `pack` writes no such lines, so the files are read.
 */
export function buildpackImageSteps(file: string, foreignRepos?: readonly string[], login?: string[], used?: UsedImageApp): string[] {
  const names = "tugra_tomls | LC_ALL=C sed 's,docker:/*, ,g' | LC_ALL=C grep -aoE '[A-Za-z0-9._/:@-]+' | grep / | sort -u";
  const said = usedImageSteps(used, names);
  if (!foreignRepos?.length && !said.length) return [];
  return [
    `if [ -e ${file} ]; then`,
    `  tugra_toml() { cat "$1"; echo; LC_ALL=C awk '${TOML_AWK}' "$1"; }`,
    `  tugra_tomls() { tugra_toml ${file}; LC_ALL=C awk '${TOML_FOLDERS_AWK}' ${file} | while IFS= read -r TUGRA_D; do if [ "$TUGRA_D" = '!' ]; then echo tugra/too-much; continue; fi; case "$TUGRA_D" in *\\\\*) TUGRA_D=$(printf %b "$TUGRA_D");; esac; if [ -e "$TUGRA_D" ]; then tugra_toml "$TUGRA_D"; fi; done; }`,
    ...(foreignRepos?.length
      ? [
          `  for TUGRA_I in $(${names}); do`,
          `  if [ "$TUGRA_I" = tugra/too-much ]; then echo "TUGRA: project.toml has too many ids and versions to check the images it uses."; exit 1; fi`,
          ...shellImageRepo(),
          `  case "$TUGRA_R" in ${foreignRepos.map(shq).join("|")}) ;; *) continue;; esac`,
          `  if ! ${askRegistry(login)}; then printf '${IMAGE_NOT_YOURS_FMT}' "$TUGRA_I"; exit 1; fi`,
          "  done",
        ]
      : []),
    ...said,
    "fi",
  ];
}

/** `NAME=value ` for one command's environment. */
export function buildPolicyEnv(path: string): string {
  return `EXPERIMENTAL_BUILDKIT_SOURCE_POLICY=${shq(path)} `;
}

/**
 * The build argument for `docker build` and `docker compose build`; goes after every argument of the app's own. The name is keyed with a
 * salt only the hub has: an app that sets this argument where the hub does not (Nixpacks passes its variables on) cannot work out another's.
 */
export function cacheNamespaceArg(app: { id: string; buildCacheSalt?: string }): string {
  const ns = app.buildCacheSalt ? createHmac("sha256", app.buildCacheSalt).update("cache-mounts").digest("hex").slice(0, 32) : app.id;
  return `--build-arg ${shq(`BUILDKIT_CACHE_MOUNT_NS=${ns}`)} `;
}
