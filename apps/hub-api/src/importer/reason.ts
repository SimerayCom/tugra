/**
 * Reasons the importer reports for what it could not carry or apply. Every entry is `{ field, reason }` plus a stable
 * `reasonCode` and its `reasonParams`: the web translates the code (`import.reason_<code>`), `reason` is the English
 * fallback (old persisted rows have no code, other API consumers read the text). Field NAMES, fixed texts and numbers
 * only: never a value (an env value, a label value or a command can carry credentials).
 */
import type { ImportReasonCode } from "@tugra/shared";

export type ReasonParams = Record<string, string | number>;

// a type alias (not an interface) so it stays assignable to Prisma's JSON input types
export type Reasoned = {
  reason: string;
  reasonCode?: ImportReasonCode;
  reasonParams?: ReasonParams;
};

/** One "not carried / could not apply" entry. */
export type Unmapped = { field: string } & Reasoned;

/** The English text per code, with `{param}` placeholders (the web's en/import.json carries the same templates). */
export const REASON_EN: Record<ImportReasonCode, string> = {
  label_invalid_key: "invalid label key",
  label_reserved_traefik: "in the reserved traefik.* namespace (owned by Tugra's ingress routing and would hijack shared proxy routes)",
  label_reserved_tugra: "in the reserved tugra.* namespace (Tugra's own bookkeeping labels)",
  label_reserved_compose: "in the reserved com.docker.compose.* namespace (Docker Compose project/service identity)",
  label_reserved_swarm: "in the reserved com.docker.swarm.* namespace (Docker Swarm service identity)",
  label_reserved_stack: "in the reserved com.docker.stack.* namespace (Docker stack identity)",
  label_duplicate: "duplicate (label keys are case-insensitive)",
  label_value_too_long: "value is longer than {max} characters",
  label_value_control: "value contains control characters",
  label_over_limit: "over the per-app label limit",
  labels_more: "{n} more not carried",
  labels_rejected: "Tugra rejected the label set",
  trigger_tag: "tag-triggered deploys have no Tugra equivalent (push only) — auto-deploy turned off",
  trigger_unknown: "unknown trigger \"{trigger}\"",
  watch_paths_invalid: "a pattern is not a valid Tugra watch-path glob — none carried",
  limits_invalid: "CPU/memory limits are outside Tugra's accepted range — none carried",
  command_compose: "a compose app declares its command in its compose file",
  command_invalid: "the command/args are not valid for Tugra's exec-form override",
  dockerfile_not_build: "inline Dockerfile applies only to Dockerfile builds",
  dockerfile_too_large: "the Dockerfile is larger than 48 KiB",
  dockerfile_nul: "Dockerfile must not contain a NUL byte",
  dockerfile_not_from: "the first instruction of the Dockerfile must be FROM (only ARG may precede it)",
  dockerfile_no_from: "the Dockerfile has no FROM instruction",
  dockerfile_invalid: "the Dockerfile text is not valid",
  dockerfile_rejected: "Tugra would not accept the Dockerfile text",
  build_target_invalid: "the build target is not a valid Dockerfile stage name",
  build_target_not_dockerfile: "a build target applies only to Dockerfile builds",
  labels_compose: "compose apps declare labels in the compose file",
  access_control_dropped: "an access-control middleware label (basic auth / IP allow-list / forward auth) was not carried; the imported app is not gated by it until you recreate it with Tugra basic auth or IP rules, before the first deploy",
  context_path: "Tugra has no separate docker build context (base directory only)",
  static_spa: "Tugra's static builds always serve an SPA fallback",
  replicas: "replicas convert the app to a swarm service — set the replica count explicitly in Tugra after import",
  domain_dns01: "uses a DNS-01 certificate. Tugra imports it as HTTP-01; enable per-host DNS-01 on the app (Domain options) after binding a DNS credential to the server",
  domain_custom_cert: "uses an uploaded certificate — upload it in Tugra (the certificate itself is not carried yet)",
  domain_no_https: "was served without HTTPS — Tugra serves custom domains over HTTPS (Let's Encrypt) and will upgrade it",
  domain_redirect: "redirects to {to} — configure the redirect in Tugra",
  domain_redirect_mode: "the source redirects to the {target} host name; Tugra could not set that redirect — pick the canonical host in the app's domain options",
  domain_service_not_compose: "targets a named service, but this is not a compose app — Tugra routes the single app container",
  domain_path_invalid: "the path is not a valid Tugra path prefix — served at the host root",
  domain_dup_route: "same host with a different path/port/service — Tugra serves one route per host",
  domain_host_invalid: "not a hostname Tugra can serve",
  domain_alias: "is the www/bare counterpart of the primary domain — Tugra already serves it there",
  domain_alias_unserved: "is the www/bare counterpart of the primary domain, but Tugra serves the primary host only — set the app's domain redirect to \"Serve both, no redirect\" in its domain options to serve it",
  domain_both_mode: "the source served the bare and the www host without a redirect; Tugra could not set that — choose \"Serve both, no redirect\" in the app's domain options",
  domain_service_no_port: "no routing port on the source — add this service domain in Tugra",
  domain_service_path: "per-service domains have no path routing in Tugra — add it manually",
  domain_service_name_invalid: "not a valid compose service name",
  domain_service_limit: "Tugra allows at most {max} service domains",
  domain_port_differs: "routes to container port {port}, but Tugra serves one container port per app ({primaryPort})",
  domain_path_differs: "uses a different path than the primary domain — Tugra's path prefix is app-wide",
  domain_extra_limit: "Tugra allows at most {max} extra domains",
  domain_primary_service: "bound to compose service \"{service}\" — Tugra routes the primary domain to the web service it infers from the compose file; verify it",
  ports_compose: "a compose app declares its published ports in its compose file",
  port_is_ingress: "container port {port} is the HTTP ingress port, already served through the proxy — publish it on the host manually if it is needed",
  port_duplicate: "host port + protocol already published by another mapping",
  ports_limit: "Tugra allows at most {max} extra published ports",
  redirects_invalid: "some redirect rules are not valid in Tugra (single-line regex/replacement, max 1024 chars) — re-create them manually",
  redirects_limit: "Tugra allows at most {max} redirect rules",
  healthcheck_invalid: "Tugra rejected the health check the source ran - set it in the app's Health check",
  docker_options_rejected: "Tugra's safety check refused the source's custom Docker options, so they were NOT applied - the app runs without them until an owner allows and sets them",
  deploy_hooks_rejected: "Tugra rejected the source's deploy commands, so they were NOT applied - set them in the app's Deploy hooks",
  setting_rejected: "Tugra rejected the setting — set it manually",
  inline_dockerfile_rejected: "Tugra rejected the setting. Set it manually",
  extras_read_failed: "could not read this app's labels or Dockerfile from the source; set them manually",
  labels_unparsable: "the label block could not be parsed",
  ingress_uninterpretable: "the source ingress could not be interpreted — configure domains and ports manually",
  basic_auth_not_carried: "basic-auth not carried — re-protect the app before cutover",
  basic_auth_users_dropped: "some basic-auth users could not be stored in Tugra — re-add them before cutover",
  custom_labels_deferred: "read when you apply: Tugra-safe labels are carried; reserved ones (traefik.*, tugra.*, com.docker.*) cannot be and are named in the import timeline",
  dockerfile_deferred: "read when you apply and set as the app's inline Dockerfile",
  coolify_basic_auth: "the source gates this app with HTTP basic auth but its user name could not be read, so the gate cannot be carried and the imported app would be public - the app is held back",
  coolify_published_ports: "these port mappings are not a plain host:container pair and are not carried: {ports}",
  coolify_file_mounts: "Coolify file mounts are not carried: {paths}. Coolify keeps their text, not a volume, so the copy starts without these files. Add each file to the Tugra app (for example as a host mount) before it goes live; directory mounts are copied with the data",
  coolify_docker_options: "custom Docker run options are carried as Coolify applies them (the options it honours, with the values it gives them); Tugra applies them only if they pass its safety check and the import result says if one was refused",
  coolify_run_options_ignored: "the source's custom Docker run options name options Coolify itself never applies ({flags}); they were not running on the source, so Tugra does not apply them either",
  coolify_run_options_unsupported: "Coolify runs this app with an entrypoint of several words from its custom Docker run options ({flags}), which a Docker option cannot carry: set it as the app's command in Tugra",
  coolify_deploy_hooks: "the pre and post deployment commands are carried as written",
  coolify_deploy_hooks_compose: "this compose app has pre or post deployment commands, which are not carried: Tugra needs the compose service they run in - set them in the app's Deploy hooks",
  coolify_db_docker_options: "the source database runs with custom Docker run options (extra flags on its container), which Tugra does not carry for a database: re-apply them by hand after the import or the database runs without them",
  coolify_db_tls_cert: "the source serves TLS with Coolify's own certificate; a copy serves TLS with a new certificate of its own, so a client that verifies the server against Coolify's CA (sslmode=verify-ca or verify-full) rejects it. Move this server in place to keep Coolify's certificate, or have those clients verify the new one",
  coolify_db_tls: "the source {engine} database serves TLS with Coolify's certificates, which a copy does not carry, so it runs without TLS: {impact}. Move this server in place to keep Coolify's certificates and TLS settings, or switch those clients off TLS before the move",
  coolify_db_init_scripts: "the source database has init scripts, which Tugra does not carry: they only matter for a new data directory (a move keeps the existing data), re-add them if you rebuild it",
  coolify_limits: "these resource limits have no Tugra equivalent and are not carried: {fields}",
  coolify_force_https_off: "the source serves this app on plain http as well (Force HTTPS is off), while Tugra redirects http to https: a client that does not follow redirects (a webhook, a device) breaks. Turn Force HTTPS on in Coolify first, or move those clients to https",
  coolify_gzip_compose: "the source compresses the responses of this compose app (gzip); Tugra routes a compose app by its own labels and does not compress them yet",
  coolify_healthcheck: "health check not carried",
  coolify_build_target: "build target not carried from Coolify yet",
  coolify_watch_paths: "watch paths not carried from Coolify yet",
  coolify_redirect: "the source redirects to the {mode} host name; Tugra serves both names without a redirect — add a redirect rule in Tugra if the canonical name matters",
  coolify_redis_conf: "the source Redis uses a custom redis.conf, which Tugra does not carry; re-apply its settings by hand after the import",
  coolify_valkey: "the source runs Valkey, which Tugra has no engine for: it is created as Redis (same protocol) with the source image kept so its dump loads; if that image cannot be carried, a stock Redis is created and a Valkey 9 dump will not load into it",
  coolify_backup_schedule: "the source runs a scheduled backup of this database ({frequency}, kept on its server); it is carried with the settings (Database backups): a guided move carries it on its own and switches it on when Tugra takes over",
  coolify_backup_schedule_s3: "the source runs a scheduled backup of this database ({frequency}) that uploads to the S3 target {target}; the schedule is carried with the settings (Database backups) and uploads to {target} once that S3 storage is carried too (its key is read with your consent)",
  coolify_multi_server: "Coolify deploys this app to more servers ({servers}). A move takes one copy, and Coolify would keep deploying the others from the same push, so the app is held back: remove the extra servers from the app in Coolify, then move it",
  coolify_previews: "Coolify runs {count} pull-request previews of this app. They are not moved: they stop answering at the switch and their data stays on the server. Previews are off in Tugra until you turn them on in the app (Coolify gave previews their own variables; Tugra previews copy the app's)",
  coolify_previews_listed: "Coolify runs {count} pull-request previews of this app ({pullRequests}). They are not moved: they stop answering at the switch and their data stays on the server. Previews are off in Tugra until you turn them on in the app; then a new push to one of those pull requests builds its preview here (Coolify gave previews their own variables; Tugra previews copy the app's)",
  coolify_previews_enabled: "Coolify builds a preview for each pull request of this app. Previews are off in Tugra until you turn them on in the app (Coolify gave previews their own variables; Tugra previews copy the app's)",
  coolify_deploy_history: "{count} past deployments are kept read-only in the app's Deployments (who deployed which commit, and when), with the build logs of the newest 100 when reading secret values is allowed for this import",
  coolify_inline_dockerfile: "an inline-Dockerfile app has no git repository; Tugra builds Dockerfile apps from a repo, so this app cannot be imported yet (repo-less Dockerfile apps are a planned feature)",
  dokploy_registry: "the registry credential is not carried; add the registry in Tugra before deploying a private image",
  dokploy_build_secrets: "build secret values are not read; re-add them as Tugra build secrets",
  dokploy_swarm_labels: "Dokploy Swarm service labels are not carried (Tugra custom labels are container labels)",
  dokploy_domains: "preview or disabled domains are not carried",
  git_lfs: "The source downloads the Git LFS files of this repository. The setting is not carried: turn on Git LFS in the app's build settings before you deploy",
  build_commands: "The source runs its own install, build or start command for this app. A command that is not one line of at most 1000 characters is not carried: check the commands in the app's build settings before you deploy",
  build_commands_railpack: "The source hands Railpack its own install, build or start command for this app. They are not carried: add them as the build variables RAILPACK_INSTALL_CMD, RAILPACK_BUILD_CMD and RAILPACK_START_CMD before you deploy",
  dokploy_submodules: "The source fetches the git submodules of this repository. The setting is not carried: turn on Git submodules in the app's build settings before you deploy",
  dokploy_compose_submodules: "The source fetches the git submodules of this repository. The setting is not carried: turn on Git submodules in the app's source settings before you deploy",
  dokploy_compose_command: "this compose project runs with its own command in Dokploy, which is not carried: Tugra starts the compose file itself, without the extra files, profiles or flags of that command",
  dokploy_compose_stack: "this project is a Docker Swarm stack in Dokploy. Tugra starts its file with Docker Compose on one server, so its services are not spread over the nodes of the swarm, and a compose file whose network has the overlay driver is refused: remove the driver line from the file before you import",
  dokploy_compose_randomize: "Dokploy adds a suffix to the names of the services, volumes and networks of this project. On Tugra they have the names in the compose file, so an app that reaches a service by its suffixed name does not find it any more",
  caprover_registry: "the app image lives in the registry CapRover pushes to; the registry credential is not carried, so add the registry in Tugra before deploying",
  caprover_nginx_config: "the app has a custom nginx configuration, which Tugra does not carry; re-create its rules as Tugra redirects, domain options or a custom label",
  caprover_pre_deploy: "the app has a pre-deploy function; Tugra does not run it, so move that step into the build or the start command",
  caprover_service_override: "the app overrides its Docker service settings (service update override); Tugra does not carry it, so set limits, labels and the command in Tugra",
  caprover_redirect_domain: "the app redirects all traffic to another domain; Tugra serves every domain of an app, so add a redirect rule in Tugra if you need it",
  caprover_default_domain: "the app is served on a sub-domain of the CapRover root domain; that name is not carried, so add a domain in Tugra",
  caprover_captain_definition: "the build is described by a captain-definition file in the repository; Tugra builds the Dockerfile in the repository, so check the first build",
};

/** A reason by code: the English fallback text rendered from its params, the code and the params themselves. */
export function why(code: ImportReasonCode, params?: ReasonParams): Reasoned {
  const reason = REASON_EN[code].replace(/\{(\w+)\}/g, (m, k: string) => (params && k in params ? String(params[k]) : m));
  return { reason, reasonCode: code, ...(params && Object.keys(params).length ? { reasonParams: params } : {}) };
}
