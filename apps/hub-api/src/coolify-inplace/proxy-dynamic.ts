/**
 * What Coolify's proxy serves beyond the apps' own labels: the files in its dynamic directory (routers to host services or other boxes,
 * middlewares, uploaded or wildcard certificates, the catch-all for unknown hosts) and the options it was started with. Read on the host,
 * before anything is switched: a host served only by such a file would get no answer once Tugra's proxy owns the ports, so the swap does not
 * start while one is not carried (said by name), and the catch-all Coolify generates is carried.
 *
 * Secrets: the host prints only the lines that carry names, rules, paths and URLs (with any user:password removed); a line with key material
 * (`-----BEGIN`, `PRIVATE`), a basic-auth user list or anything else never leaves the box. The hub keeps names, hosts and counts.
 */
import { LOG_ROTATION_ARGS, PROXY_NETWORK, shq } from "../deploy/deploy-script";
import { PROXY_DYNAMIC_DIR } from "../deploy/panel-router";

export const PXCFG_MARK = "TUGRA_IP_PXCFG";
const PXCFG_END = "TUGRA_IP_PXCFG_END";
const HEX64 = /^[0-9a-f]{64}$/;
// a path below the dynamic directory: Traefik reads its sub-directories too
const FILE_RE = /^[A-Za-z0-9._/-]{1,200}$/;

/** The file Coolify writes for unknown hosts (Server::setupDefaultRedirect): a 503, or a redirect to the configured URL. */
export const COOLIFY_CATCHALL_FILE = "default_redirect_503.yaml";
/** Tugra's copy of it, in Tugra's own dynamic directory. */
export const TUGRA_CATCHALL_FILE = `${PROXY_DYNAMIC_DIR}/coolify-catchall.yml`;

/** Coolify's static server of its unknown-host page (Server::setupProxyErrorPageContainer): `503.html` under `/www`. */
export const COOLIFY_ERROR_PAGE_CONTAINER = "coolify-proxy-error-pages";
/** Tugra's own static server of the carried page, reached by Tugra's proxy only (no published port); the `tugra-` prefix keeps tenants off the name. */
export const ERROR_PAGE_CONTAINER = "tugra-error-page";
export const ERROR_PAGE_DIR = "/etc/tugra/error-page";
export const ERROR_PAGE_MAX_BYTES = 262_144;
/** Alpine's busybox has no httpd applet; the official busybox image does. Pinned by its index digest. */
export const ERROR_PAGE_IMAGE = "busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec";
const ERROR_PAGE_PORT = 8080;

// `docker cp` to stdout reads the file of a running or stopped container without running anything in it; one byte over the limit tells "too large"
const readErrorPage = `docker cp ${COOLIFY_ERROR_PAGE_CONTAINER}:/www/503.html - 2>/dev/null | tar -xOf - 2>/dev/null | head -c ${ERROR_PAGE_MAX_BYTES + 1}`;
// HTML only: what starts the file must look like a page
const HTML_START = `grep -qiE '<(!doctype html|html|head|body)'`;

/**
 * Read-only: the dynamic directory of Coolify's proxy (wherever its `/traefik` mount is on this host) and the option names of its command.
 * Per file: `file|<name>|yaml` (or `other` for a format Tugra does not read), then its kept lines. Run in the host's namespaces.
 * Only what Traefik's file provider loads is listed: it walks the directory recursively and takes `.yml`, `.yaml` and `.toml`, nothing else
 * (a Caddyfile, `*.caddy`, a certificate, a README are never read by it, so they never block). `<name>` is the path below the directory.
 */
export function buildProxyConfigReadScript(containerId: string): string {
  if (!HEX64.test(containerId)) throw new Error("inplace: invalid proxy container");
  const M = PXCFG_MARK;
  const keep = [
    // a bare key (a section, a router / middleware / service name)
    "[A-Za-z0-9_.@-]+:[[:space:]]*$",
    // a setting that names something or routes something, optionally as a list entry
    "(-[[:space:]]+)?(rule|certFile|keyFile|service|priority|url|certResolver|entryPoints|middlewares|prefixes|regex|replacement|permanent|scheme)[[:space:]]*:",
    // a plain word in a list (an entry point, a middleware name)
    "-[[:space:]]+[\"']?[A-Za-z0-9_.@:/-]+[\"']?[[:space:]]*$",
  ];
  return [
    "set -u",
    `C=${shq(containerId)}`,
    `S=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/traefik"}}{{.Source}}{{end}}{{end}}' "$C" 2>/dev/null) || S=""`,
    `[ -n "$S" ] || S=/data/coolify/proxy`,
    `case "$S" in /*) ;; *) echo "${M}|nodir"; echo ${PXCFG_END}; exit 0;; esac`,
    `docker inspect -f '{{range .Config.Cmd}}{{println .}}{{end}}' "$C" 2>/dev/null | sed 's/=.*//' | grep -E '^--[A-Za-z0-9._-]{1,120}$' | head -n 200 | sed 's/^/${M}|flag|/'`,
    `D="$S/dynamic"`,
    `[ -d "$D" ] || { echo "${M}|nodir"; echo ${PXCFG_END}; exit 0; }`,
    // a loaded kind whose path holds a newline cannot be listed one per line: it blocks, unnamed (the trailing slash reads a symlinked directory)
    `find "$D/" \\( -type f -o -type l \\) \\( -iname '*.yml' -o -iname '*.yaml' -o -iname '*.toml' \\) -path '*\n*' 2>/dev/null | head -n 1 | grep -q . && echo "${M}|file|-|badname"`,
    // no depth limit, as Traefik has none (find does not follow directory symlinks, so it cannot loop)
    `find "$D/" \\( -type f -o -type l \\) 2>/dev/null | LC_ALL=C sort | while IFS= read -r f; do`,
    `  [ -f "$f" ] || continue`,
    `  n="\${f#"$D"/}"; n="\${n#/}"`,
    `  low=$(printf %s "$n" | tr 'A-Z' 'a-z')`,
    `  case "$low" in *.yaml|*.yml|*.toml) ;; *) continue;; esac`,
    `  case "$n" in *[!A-Za-z0-9._/-]*) echo "${M}|file|-|badname"; continue;; esac`,
    `  case "$low" in *.toml) printf '${M}|file|%s|other\\n' "$n"; continue;; esac`,
    `  printf '${M}|file|%s|yaml\\n' "$n"`,
    `  tr -d '\\r' < "$f" | grep -v -e '-----' -e 'PRIVATE' | sed -E 's#://[^@/[:space:]]*@#://#' | grep -E ${shq(`^[[:space:]]*(${keep.join("|")})`)} | head -n 2000 | while IFS= read -r l; do printf '${M}|line|%s|%s\\n' "$n" "$l"; done`,
    "done",
    // can the unknown-host page be carried (there, HTML, within the size limit)? The page itself never leaves the box
    `n=$(${readErrorPage} | wc -c | tr -d ' ')`,
    `if [ "$n" -gt 0 ] && [ "$n" -le ${ERROR_PAGE_MAX_BYTES} ] && ${readErrorPage} | head -c 4096 | ${HTML_START}; then echo "${M}|errorpage|ok"; else echo "${M}|errorpage|no"; fi`,
    `echo ${PXCFG_END}`,
    "",
  ].join("\n");
}

export interface ProxyRouter {
  name: string;
  /** The hosts its rule names (`Host`, `HostSNI`); `*` for a rule that matches more than named hosts (a regexp, a path only). */
  hosts: string[];
}

export interface ProxyFile {
  file: string;
  /** `catchall`: Coolify's own unknown-host file (carried). `carried`: nothing in it changes what is served. `not_carried`: it routes hosts or holds certificates Tugra does not serve. `unreadable`: a format Tugra does not read. */
  state: "catchall" | "carried" | "not_carried" | "unreadable";
  routers: ProxyRouter[];
  middlewares: string[];
  /** Certificates the file lists (`tls.certificates`). */
  certs: number;
}

export interface ProxyConfig {
  files: ProxyFile[];
  /** Option names of the proxy's command that Coolify does not start it with (`--entrypoints.https.forwardedheaders.trustedips`): not carried. */
  extraFlags: string[];
  /** What Coolify answers an unknown host with: a 503, a redirect to `url`, or nothing (Coolify's default page is off). */
  /**
   * `errorPage`: Coolify answered unknown hosts with its own error page (its error-pages container). `pageCarried`: that page could be read and
   * Tugra serves it too; false = unknown hosts get a plain 503.
   */
  catchall: { kind: "503"; errorPage?: true; pageCarried?: boolean } | { kind: "redirect"; url: string } | null;
}

/** Coolify's own proxy options (generateDefaultProxyConfiguration, every 4.x release): anything else was added by the owner. Compared lower-case. */
const DEFAULT_FLAG_PREFIXES = [
  "--ping",
  "--api.dashboard",
  "--api.insecure",
  "--log.level",
  "--accesslog.filepath",
  "--accesslog.bufferingsize",
  "--entrypoints.http.address",
  "--entrypoints.https.address",
  "--entrypoints.http.http.encodequerysemicolons",
  "--entrypoints.https.http.encodequerysemicolons",
  "--entrypoints.http.http2.maxconcurrentstreams",
  "--entrypoints.https.http2.maxconcurrentstreams",
  "--entrypoints.https.http3",
  "--providers.file.directory",
  "--providers.file.watch",
  "--certificatesresolvers.letsencrypt.acme",
  "--providers.docker",
  "--providers.swarm",
  "--global.sendanonymoususage",
  "--global.checknewversion",
];
const isDefaultFlag = (f: string): boolean => {
  const l = f.toLowerCase();
  return DEFAULT_FLAG_PREFIXES.some((p) => l === p || l.startsWith(`${p}.`));
};

/** The hosts a Traefik rule names; `*` when it can match a host it does not name. */
export function ruleHosts(rule: string): string[] {
  const hosts = new Set<string>();
  for (const m of rule.matchAll(/\b(?:Host|HostSNI)\(\s*([^)]*)\)/g)) for (const h of m[1].matchAll(/[`"']([^`"']+)[`"']/g)) hosts.add(h[1].toLowerCase());
  // every alternative of the rule must name its hosts, or it matches hosts it does not name
  const open = /HostRegexp|HostSNIRegexp/.test(rule) || rule.split("||").some((alt) => !/\b(?:Host|HostSNI)\(/.test(alt));
  if (open) hosts.add("*");
  return [...hosts].sort();
}

const unquote = (v: string): string => v.trim().replace(/^["'`](.*)["'`]$/, "$1");

/** A file's kept lines as the parts Tugra cares about: router names with their rules, middleware names, the number of certificates. */
export function parseProxyFile(file: string, lines: readonly string[]): Omit<ProxyFile, "state"> & { catchallUrl?: string; catchallRouter?: boolean } {
  const routers = new Map<string, string>();
  const middlewares = new Set<string>();
  let certs = 0;
  let replacement: string | undefined;
  const stack: Array<{ indent: number; key: string }> = [];
  for (const raw of lines) {
    let t = raw.trimStart();
    let indent = raw.length - t.length;
    // a list entry's own keys sit where its text starts (`- certFile: x` under `certificates:`)
    if (t.startsWith("- ")) {
      indent += 2;
      t = t.slice(2).trimStart();
    }
    const m = /^([A-Za-z0-9_.@-]+)\s*:\s*(.*)$/.exec(t.trimEnd());
    if (!m) continue;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const [, key, value] = m;
    const path = stack.map((x) => x.key.toLowerCase());
    const n = path.length;
    const k = key.toLowerCase();
    const inRouters = n >= 2 && path[n - 1] === "routers" && ["http", "tcp", "udp"].includes(path[n - 2]);
    const routerName = n >= 3 && path[n - 2] === "routers" && ["http", "tcp", "udp"].includes(path[n - 3]) ? stack[n - 1].key : null;
    if (inRouters && !routers.has(key)) routers.set(key, "");
    if (n >= 2 && path[n - 1] === "middlewares" && path[n - 2] === "http") middlewares.add(key);
    if (routerName && k === "rule") routers.set(routerName, unquote(value));
    if (k === "certfile" && path.includes("tls")) certs += 1;
    if (k === "replacement" && path.includes("middlewares")) replacement = unquote(value);
    if (value === "" || value === "|" || value === ">") stack.push({ indent, key });
  }
  const out = {
    file,
    routers: [...routers.entries()].map(([name, rule]) => ({ name, hosts: rule ? ruleHosts(rule) : ["*"] })).sort((a, b) => (a.name < b.name ? -1 : 1)),
    middlewares: [...middlewares].sort(),
    certs,
  };
  // Coolify writes its catch-all as one router (`catchall`, both entry points) or, with its custom error pages on, as two (`catchall` on https and
  // `catchall-http` on http) behind an `error-pages` middleware: both are its unknown-host answer when every router matches any host
  const names = [...routers.keys()];
  const catchallRouter = names.includes("catchall") && names.every((n) => n === "catchall" || n === "catchall-http") && out.routers.every((r) => r.hosts.length === 1 && r.hosts[0] === "*");
  return { ...out, ...(replacement ? { catchallUrl: replacement } : {}), catchallRouter };
}

/** Parse the read. `null` for a cut output or one with no END marker (never a pass on a partial read). */
export function parseProxyConfig(out: string): ProxyConfig | null {
  if (out.includes("…(truncated)")) return null;
  const lines = out.split(/\r?\n/);
  if (!lines.includes(PXCFG_END)) return null;
  const flags = new Set<string>();
  const kinds = new Map<string, "yaml" | "other" | "badname">();
  const body = new Map<string, string[]>();
  let page: boolean | undefined;
  for (const l of lines) {
    if (!l.startsWith(`${PXCFG_MARK}|`)) continue;
    const f = l.split("|");
    if (f[1] === "errorpage" && f.length === 3) page = f[2] === "ok";
    else if (f[1] === "flag" && f.length === 3 && /^--[A-Za-z0-9._-]{1,120}$/.test(f[2])) flags.add(f[2]);
    else if (f[1] === "file" && f.length === 4 && (f[3] === "yaml" || f[3] === "other" || f[3] === "badname")) {
      // a name its lines cannot be read under (too long) is blocking, unnamed: its lines would be dropped and the file would pass as carried
      const bad = f[3] === "badname" || !FILE_RE.test(f[2]);
      kinds.set(bad ? `?${kinds.size}` : f[2], bad ? "badname" : f[3]);
    } else if (f[1] === "line" && f.length >= 4 && FILE_RE.test(f[2])) body.set(f[2], [...(body.get(f[2]) ?? []), f.slice(3).join("|")]);
  }
  const files: ProxyFile[] = [];
  let catchall: ProxyConfig["catchall"] = null;
  for (const [file, kind] of kinds) {
    if (kind !== "yaml") {
      files.push({ file: kind === "badname" ? "(unnamed file)" : file, state: "unreadable", routers: [], middlewares: [], certs: 0 });
      continue;
    }
    const p = parseProxyFile(file, body.get(file) ?? []);
    const { catchallUrl, catchallRouter, ...view } = p;
    if (file === COOLIFY_CATCHALL_FILE && catchallRouter && p.certs === 0) {
      catchall = catchallUrl && /^https?:\/\/[\x21-\x7e]{1,500}$/.test(catchallUrl) ? { kind: "redirect", url: catchallUrl } : { kind: "503", ...(p.middlewares.includes("error-pages") ? { errorPage: true as const, ...(page === undefined ? {} : { pageCarried: page }) } : {}) };
      files.push({ ...view, state: "catchall" });
      continue;
    }
    // a file that routes nothing and holds no certificate (middlewares only): Tugra's apps never reference Coolify's file middlewares
    files.push({ ...view, state: p.routers.length > 0 || p.certs > 0 ? "not_carried" : "carried" });
  }
  return { files: files.sort((a, b) => (a.file < b.file ? -1 : 1)), extraFlags: [...flags].filter((f) => !isDefaultFlag(f)).sort(), catchall };
}

/** The files that keep the swap from starting: they route hosts or hold certificates Tugra does not serve, or cannot be read. */
export const blockingFiles = (c: ProxyConfig | null | undefined): ProxyFile[] => (c?.files ?? []).filter((f) => f.state === "not_carried" || f.state === "unreadable");

/**
 * Write Tugra's copy of Coolify's catch-all (an unknown host answers 503, or is redirected to Coolify's redirect URL) into Tugra's own dynamic
 * directory, with Tugra's entry points. With the page carried, the 503 gets its body from Tugra's static server (see
 * buildErrorPageInstallScript, which must have run): the YAML is fixed text, nothing of the page goes into it. Lowest priority: every real route wins over it, as on Coolify. A tls section, as in Coolify's file (its catch-all router carries tls with its resolver): unknown hosts are answered over HTTPS, as on Coolify.
 */
export function buildCatchallInstallScript(c: NonNullable<ProxyConfig["catchall"]>): string {
  const yml =
    c.kind === "redirect"
      ? [
          "http:",
          "  routers:",
          "    coolify-catchall:",
          "      entryPoints: [web, websecure]",
          "      rule: PathPrefix(`/`)",
          "      priority: -1000",
          "      service: coolify-catchall-noop",
          "      tls: {}",
          "      middlewares: [coolify-catchall-redirect]",
          "  middlewares:",
          "    coolify-catchall-redirect:",
          "      redirectRegex:",
          "        regex: '(.*)'",
          `        replacement: ${JSON.stringify(c.url)}`,
          "        permanent: false",
          "  services:",
          "    coolify-catchall-noop:",
          "      loadBalancer:",
          "        servers:",
          "          - url: ''",
        ]
      : [
          "http:",
          "  routers:",
          "    coolify-catchall:",
          "      entryPoints: [web, websecure]",
          "      rule: PathPrefix(`/`)",
          "      priority: -1000",
          "      service: coolify-catchall-noop",
          "      tls: {}",
          ...(c.pageCarried
            ? [
                "      middlewares: [coolify-catchall-page]",
                "  middlewares:",
                "    coolify-catchall-page:",
                "      errors:",
                "        status: ['503']",
                "        service: coolify-catchall-page",
                "        query: /503.html",
              ]
            : []),
          "  services:",
          "    coolify-catchall-noop:",
          "      loadBalancer:",
          "        servers: []",
          ...(c.pageCarried ? ["    coolify-catchall-page:", "      loadBalancer:", "        servers:", `          - url: 'http://${ERROR_PAGE_CONTAINER}:${ERROR_PAGE_PORT}'`] : []),
        ];
  if (c.kind === "redirect" && !/^https?:\/\/[\x21-\x7e]{1,500}$/.test(c.url)) throw new Error("inplace: invalid redirect url");
  const b64 = Buffer.from(`${yml.join("\n")}\n`, "utf8").toString("base64");
  return ["set -u", `mkdir -p ${shq(PROXY_DYNAMIC_DIR)}`, `printf %s ${shq(b64)} | base64 -d > ${shq(`${TUGRA_CATCHALL_FILE}.tmp`)} && mv ${shq(`${TUGRA_CATCHALL_FILE}.tmp`)} ${shq(TUGRA_CATCHALL_FILE)} && echo TUGRA_IP_CATCHALL_OK`, ""].join("\n");
}

/**
 * Copy Coolify's unknown-host page into Tugra's own directory and serve it from a locked-down static container on the proxy network: read-only
 * root and page, no capability, no published port, no Docker socket, bounded memory and processes. Run in the host's namespaces. Prints the OK
 * marker only when the server is up; anything else leaves the plain 503.
 */
export function buildErrorPageInstallScript(): string {
  const tmp = shq(`${ERROR_PAGE_DIR}/.503.html.tmp`);
  const dir = shq(ERROR_PAGE_DIR);
  const img = shq(ERROR_PAGE_IMAGE);
  return [
    "set -u",
    `mkdir -p ${dir} && chmod 755 ${dir} || exit 0`,
    `rm -f ${tmp}`,
    `${readErrorPage} > ${tmp}`,
    `n=$(wc -c < ${tmp} | tr -d ' ')`,
    `if [ "$n" -gt 0 ] && [ "$n" -le ${ERROR_PAGE_MAX_BYTES} ] && head -c 4096 ${tmp} | ${HTML_START}; then :; else rm -f ${tmp}; exit 0; fi`,
    `chmod 644 ${tmp} && mv ${tmp} ${shq(`${ERROR_PAGE_DIR}/503.html`)} || exit 0`,
    `docker image inspect ${img} >/dev/null 2>&1 || docker pull -q ${img} >/dev/null 2>&1 || exit 0`,
    `docker rm -f ${ERROR_PAGE_CONTAINER} >/dev/null 2>&1 || true`,
    [
      `docker run -d --name ${ERROR_PAGE_CONTAINER} --restart unless-stopped --network ${PROXY_NETWORK}`,
      "--read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --memory 32m --memory-swap 32m --pids-limit 32",
      `--label tugra.managed=true --label tugra.system=error-page ${LOG_ROTATION_ARGS}`,
      `-v ${shq(`${ERROR_PAGE_DIR}:/www:ro`)} ${img} httpd -f -p ${ERROR_PAGE_PORT} -h /www >/dev/null 2>&1 || exit 0`,
    ].join(" "),
    // `run -d` returns before the server has started: one that exits at once must not be routed to
    "sleep 3",
    `[ "$(docker inspect -f '{{.State.Running}} {{.State.Restarting}} {{.RestartCount}}' ${ERROR_PAGE_CONTAINER} 2>/dev/null)" = "true false 0" ] || { docker rm -f ${ERROR_PAGE_CONTAINER} >/dev/null 2>&1; exit 0; }`,
    "echo TUGRA_IP_ERRPAGE_OK",
    "",
  ].join("\n");
}

/** Remove Tugra's copy of the catch-all, with the carried page and its server (the give-back: Coolify's proxy serves its own again). */
export const buildCatchallRemoveScript = (): string =>
  ["set -u", `rm -f ${shq(TUGRA_CATCHALL_FILE)}`, `docker rm -f ${ERROR_PAGE_CONTAINER} >/dev/null 2>&1 || true`, `rm -rf ${shq(ERROR_PAGE_DIR)}`, "echo TUGRA_IP_CATCHALL_REMOVED", ""].join("\n");
