import { isIP } from "node:net";
import { z } from "zod";
import { isValidIpOrCidr } from "../common/ip-allowlist";
import { DEFAULT_PART_MIB, MAX_PART_MIB, MIN_PART_MIB, clampPartMib } from "../app-moves/part-size";
import { HA_PORT_DEFAULT, parseAgentUrls, parseHostPort } from "../ha/ha-config";

/**
 * Environment schema. The hub FAILS CLOSED — it will not boot with missing or
 * weak security-critical config (no insecure defaults, ever).
 */
function isBase64Seed32(s: string): boolean {
  try {
    return Buffer.from(s, "base64").length === 32;
  } catch {
    return false;
  }
}

/** A base64-encoded ed25519 SPKI DER public key is exactly 44 bytes. */
function isBase64Ed25519Spki(s: string): boolean {
  try {
    return Buffer.from(s, "base64").length === 44;
  } catch {
    return false;
  }
}

export const envSchema = z
  .object({
  // No default: an UNSET NODE_ENV is treated as production below (fail closed),
  // so a prod deploy that forgets to set it still requires HUB_SIGNING_KEY.
  NODE_ENV: z.enum(["development", "production", "test"]).optional(),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  // Fail fast instead of hanging: a Redis command that cannot complete within this many ms rejects
  // (default 10s). Guards the auth path (login rate-limit, refresh-token store) and every other Redis
  // user from blocking indefinitely when Redis is unreachable. A transient reconnect blip under this
  // window still succeeds (maxRetriesPerRequest stays unbounded, so a short blip is retried, not failed).
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  HUB_PORT: z.coerce.number().int().positive().default(3000),
  // Several hub copies on one database and Redis, off by default. "1" = this process first asks for the lease that lets one copy run the
  // hub; the others wait and take over. Every copy needs the same .env and the same version. Unset = one hub, exactly as without the setting.
  HUB_HA: z.enum(["0", "1"]).optional(),
  // The internal port on which the running copy takes the connections the other copies pass on (default 3009). Never publish it.
  HUB_HA_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
  // host:port under which the other copies reach HUB_HA_PORT. Default: this container's host name, which is enough on one Docker network.
  HUB_HA_ADDRESS: z.string().optional().refine((v) => !v || parseHostPort(v) !== null, "HUB_HA_ADDRESS must be host:port (an IPv6 address in brackets)"),
  // Public agent addresses of the copies (comma-separated wss://host/agent), given to agents behind the panel's own address.
  HUB_HA_AGENT_URLS: z.string().optional().refine((v) => {
    try {
      parseAgentUrls(v);
      return true;
    } catch {
      return false;
    }
  }, "HUB_HA_AGENT_URLS must be a comma-separated list of wss://<domain>/agent addresses"),
  // Seconds after which a copy that stopped answering is replaced (default 30).
  HUB_HA_LEASE_SEC: z.coerce.number().int().min(10).max(300).optional(),
  JWT_ACCESS_SECRET: z.string().min(16, "JWT_ACCESS_SECRET must be at least 16 chars"),
  JWT_REFRESH_SECRET: z.string().min(16, "JWT_REFRESH_SECRET must be at least 16 chars"),
  SECRETS_ENCRYPTION_KEY: z.string().min(16, "SECRETS_ENCRYPTION_KEY must be at least 16 chars"),
  // Key rotation: comma-separated PREVIOUS passphrases that may still open old ciphertexts while the stored
  // secrets are re-encrypted under SECRETS_ENCRYPTION_KEY (Settings → Instance → Secrets encryption key). Each
  // entry obeys the same floor; drop it once the status shows nothing left under the old key.
  SECRETS_ENCRYPTION_KEY_PREVIOUS: z
    .string()
    .optional()
    .refine((v) => !v || v.split(",").every((p) => !p.trim() || p.trim().length >= 16), "every SECRETS_ENCRYPTION_KEY_PREVIOUS entry must be at least 16 chars"),
  // The hub's ed25519 command-signing identity (base64 32-byte seed). Optional in
  // dev/test (an ephemeral key is generated), but REQUIRED in production so the
  // identity is stable across restarts and consistent across instances.
  HUB_SIGNING_KEY: z
    .string()
    .refine(isBase64Seed32, "HUB_SIGNING_KEY must be a base64-encoded 32-byte ed25519 seed")
    .optional(),
  ACME_EMAIL: z.string().email().optional(), // Let's Encrypt account email (deploy SSL)
  // Key type of NEW Let's Encrypt certificates. Unset = EC384; RSA4096 is the way back for visitors with a client that cannot do ECDSA.
  ACME_KEY_TYPE: z.enum(["EC384", "RSA4096"]).optional(),
  // Panel-TLS (DİLİM 1): opt-in auto-HTTPS for the control panel. PANEL_TLS="1" + PANEL_DOMAIN (written by
  // install.sh --auto-tls) provision the panel's Traefik file-provider router; both unset = bring-your-own
  // proxy (unchanged). PANEL_TLS=1 + PANEL_DOMAIN take precedence over the DB value and are synced to it at
  // bootstrap. The domain format is validated strictly at provisioning time (panel-router.validatePanelDomain).
  PANEL_TLS: z.enum(["0", "1"]).optional(),
  PANEL_DOMAIN: z.string().optional(),
  // "1" = the panel is also served host-less on http://<server-ip>/ by Tugra's own proxy (a plain install with no
  // domain; install.sh writes it, the in-app panel-domain change clears it). Cleared once a domain is live.
  PANEL_IP_ROUTE: z.enum(["0", "1"]).optional(),
  // Optional DNS-01 for the panel (install.sh --acme-dns-cloudflare): a real Let's Encrypt cert at the
  // origin WHILE the record stays Cloudflare-proxied (IP hidden). Optional: HTTP-01 usually works through the proxy too.
  // When both are set, the panel uses the le-dns resolver with the token (passed to Traefik via a 0600
  // env-file, never argv). ACME_DNS_TOKEN is a secret, kept only in the 0600 .env.
  ACME_DNS_PROVIDER: z.string().optional(),
  ACME_DNS_TOKEN: z.string().optional(),
  // Public base URL the agent dials back to (e.g. https://hub.example.com). Used to
  // build the install command; falls back to the request Host when unset.
  HUB_PUBLIC_URL: z.string().url().optional(),
  // Optional, opt-in: enables AI deploy-log analysis (logs are sent to Anthropic).
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  ANTHROPIC_MODEL: z.string().min(1).optional(),
  // Optional: overrides the agent image the `/install/agent.sh` bootstrap pulls (custom registry /
  // air-gapped mirror). Defaults to the version-matched `ghcr.io/simeraycom/tugra-agent:<hub version>`.
  AGENT_IMAGE: z.string().min(1).optional(),
  // Optional, opt-in: "Sign in with GitHub". When unset, the OAuth routes return
  // a friendly "unconfigured" redirect and the app boots normally.
  GITHUB_OAUTH_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_OAUTH_CLIENT_SECRET: z.string().min(1).optional(),
  // Optional override of the callback URL sent to GitHub (and registered in the OAuth app). Unset = derived:
  // `<HUB_PUBLIC_URL>/auth/oauth/github/callback` when hub and web share one origin (--domain), otherwise
  // `<WEB_PUBLIC_URL>/api/auth/oauth/github/callback` (the web's same-origin proxy, for the raw two-port install).
  GITHUB_OAUTH_CALLBACK_URL: z.string().url().optional(),
  // Web origin the OAuth callback hands tokens back to (the SPA).
  WEB_PUBLIC_URL: z.string().url().default("http://localhost:3001"),
  // Optional first-run claim code. When set AND the instance is not yet initialized, the FIRST account can
  // only be created with the matching code — so on a freshly installed box reachable on a LAN/public IP,
  // a random visitor can't claim the owner account before you do. Irrelevant once initialized; unset = off
  // (dev/e2e/existing installs behave exactly as before). Generated + printed by scripts/install.sh.
  SETUP_CODE: z.string().min(1).optional(),
  // Optional end of the setup code's life (ISO-8601 with an offset, e.g. 2026-12-20T18:00:00Z). Past it, the code no longer claims the
  // owner: a new code (and a new time) is set on the server. Unset = the code does not expire (existing installs unchanged).
  SETUP_CODE_NOT_AFTER: z.string().datetime({ offset: true }).optional(),
  // Turnkey single-box install only: the enroll token the bundled local agent uses. When set, the first
  // owner registration auto-provisions the local box as the "This machine" server so no
  // agent command is pasted. Unset everywhere else (manual/remote enrollment unchanged). FAIL CLOSED on a
  // weak value: the enroll endpoint authenticates an agent by this token alone, so a guessable one would let
  // a rogue agent claim "This machine" during the enrollment window. install.sh generates a 48-char hex token.
  LOCAL_AGENT_ENROLL_TOKEN: z
    .string()
    .min(32, "LOCAL_AGENT_ENROLL_TOKEN must be at least 32 chars — a high-entropy enroll token, not a guessable value")
    .optional(),
  // Turnkey single-box install only: the host's real public IP, best-effort-detected by install.sh. When set,
  // provisionLocalServer pins it on "This machine" (ipSource="manual") so deployed app URLs are reachable from
  // outside — without it the hub would fall back to the agent's in-container docker-bridge address. Optional;
  // a blank/private/garbage value is ignored (re-validated with isPublicIp before it is used).
  LOCAL_SERVER_PUBLIC_IP: z.string().optional(),
  // Import wizard: the address a source (Coolify) sees this hub connect from, shown so the owner can put it into the source's
  // Allowed IPs list. Optional operator override for a hub behind NAT / another egress gateway / a LAN-only source; unset =
  // the public address of the hub's own server record, or "unknown". The hub never probes a public IP-echo service for it.
  IMPORT_EGRESS_IP: z
    .string()
    .optional()
    .refine((v) => !v || isIP(v.trim()) !== 0, "IMPORT_EGRESS_IP must be a single IPv4 or IPv6 address"),
  // The uiMode new accounts get by default. A turnkey single-box install sets "home" so the owner lands on
  // the launcher; unset → "home"/"fleet" falls back to the schema default ("fleet").
  DEFAULT_UI_MODE: z.enum(["fleet", "home"]).optional(),
  // Set to "true" only when the hub sits behind a trusted reverse proxy, so the
  // observed agent source IP is read from X-Forwarded-For instead of the (proxy)
  // TCP peer. Off by default — the raw peer address cannot be spoofed by agents.
  HUB_TRUSTED_PROXY: z.enum(["true", "false"]).optional(),
  // With HUB_TRUSTED_PROXY=true, X-Forwarded-For is honored only when the TCP peer is a private/loopback/docker
  // address. A reverse proxy with a PUBLIC egress IP (cross-host setups) must be listed here: comma-separated
  // IPs/CIDRs. "0.0.0.0/0,::/0" trusts any peer (only safe when the hub port is reachable by the proxy alone).
  HUB_TRUSTED_PROXY_CIDRS: z
    .string()
    .optional()
    .refine(
      (v) => !v || v.split(",").every((p) => !p.trim() || isValidIpOrCidr(p.trim())),
      "every HUB_TRUSTED_PROXY_CIDRS entry must be a valid IP or CIDR (comma-separated)",
    ),
  // Opt-in strict mode, off by default. "true" trusts ONLY the HUB_TRUSTED_PROXY_CIDRS peers for X-Forwarded-For
  // (default mode also trusts any private/loopback/docker peer, so another host on the same LAN that reaches the raw
  // hub port could forge its source IP). Requires HUB_TRUSTED_PROXY=true and at least one CIDR, or boot fails.
  HUB_TRUSTED_PROXY_STRICT: z.enum(["true", "false"]).optional(),
  // Opt-in Cloudflare orange-cloud mode, off by default. Behind Cloudflare's proxy every peer is a Cloudflare edge, so
  // the client is CF-Connecting-IP — trusted ONLY when the hop the trusted proxy observed (the rightmost
  // X-Forwarded-For entry) is a published Cloudflare edge range (vendored in @tugra/shared). Requires
  // HUB_TRUSTED_PROXY=true, or boot fails.
  HUB_TRUSTED_PROXY_CLOUDFLARE: z.enum(["true", "false"]).optional(),
  // Extra Cloudflare edge ranges (comma-separated IPs/CIDRs), ADDITIVE to the vendored list — an operator escape hatch
  // when Cloudflare publishes a new range before the next release. Only meaningful with HUB_TRUSTED_PROXY_CLOUDFLARE.
  HUB_TRUSTED_PROXY_CLOUDFLARE_EXTRA_CIDRS: z
    .string()
    .optional()
    .refine(
      (v) => !v || v.split(",").every((p) => !p.trim() || isValidIpOrCidr(p.trim())),
      "every HUB_TRUSTED_PROXY_CLOUDFLARE_EXTRA_CIDRS entry must be a valid IP or CIDR (comma-separated)",
    ),
  // Product edition (open-core): "community" (OSS, default) | "pro" | "cloud". Build/license-injected,
  // not owner-settable. Validated here for fail-fast boot; @tugra/shared also normalises it defensively.
  TUGRA_EDITION: z.enum(["community", "pro", "cloud"]).default("community"),
  // Allow notification channels (webhook/ntfy/gotify/smtp) to target private LAN addresses
  // (RFC1918/CGNAT/ULA). Off by default — a self-hoster running an internal ntfy/gotify/SMTP sets
  // this to "true". Cloud-metadata (169.254.169.254), loopback and link-local stay blocked regardless.
  NOTIFY_ALLOW_PRIVATE_TARGETS: z.enum(["true", "false"]).default("false"),
  // Collapse duplicate notifications: within this many seconds, a repeat of the SAME (channel, event,
  // entity) GENERAL alert is suppressed — throttles a resource that fails repeatedly (a deploy/backup
  // failing every run). 0 disables it. Monitor up/down are EXEMPT (the monitor runner's state machine +
  // resendEvery are their authoritative throttle, and a time window would drop real re-alerts / a re-DOWN
  // after recovery); events without a unique entity id are never deduped.
  NOTIFY_DEDUPE_WINDOW_SEC: z.coerce.number().int().nonnegative().default(60),
  // Timeout (ms) for a single bulk/fleet shell command run on a server. Bulk runs arbitrary operator
  // commands across many servers, so the default is generous (5 min) — the old hard-coded 20s failed any
  // real task (migrations, long installs). Raise it for very long maintenance commands.
  BULK_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  // Global HTTP rate limit (per client IP, per window) applied by ThrottlerGuard. Defaults: 120 requests
  // per 60s. Raise the limit / shorten the window for a busy dashboard (5s polling) or a no-domain install
  // where every browser user shares one proxy-IP bucket; set very high to effectively disable throttling.
  THROTTLE_TTL_MS: z.coerce.number().int().positive().default(60_000),
  THROTTLE_LIMIT: z.coerce.number().int().positive().default(120),
  // Agent WebSocket gateway limits. AGENT_WS_AUTH_DEADLINE_MS closes a connection that has not authenticated
  // in time (default 10s); AGENT_WS_MAX_PAYLOAD_BYTES caps a single inbound frame (default 64 MiB; the ws
  // default is 100 MiB). Read directly by the gateway; validated here so a bad value fails fast at boot.
  AGENT_WS_AUTH_DEADLINE_MS: z.coerce.number().int().positive().optional(),
  AGENT_WS_MAX_PAYLOAD_BYTES: z.coerce.number().int().positive().optional(),
  // Base domain for generated sslip.io-style magic domains. Overridable to nip.io
  // (or a self-hosted wildcard) if sslip.io is blocked; per-server magicSuffix wins.
  MAGIC_DOMAIN_SUFFIX: z.string().min(1).default("sslip.io"),
  // Transactional email (password reset, email verification, team invites). All optional:
  // when MAIL_HOST is unset the mailer is fail-soft (no email is sent, flows still work; reset/verify
  // links are logged to the hub server console, i.e. `docker logs`).
  MAIL_HOST: z.string().min(1).optional(),
  MAIL_PORT: z.coerce.number().int().positive().default(587),
  MAIL_SECURE: z.enum(["true", "false"]).default("false"),
  MAIL_USER: z.string().min(1).optional(),
  MAIL_PASS: z.string().min(1).optional(),
  MAIL_FROM: z.string().min(1).default("Tugra <no-reply@localhost>"),
  // When true, unverified users are blocked from write actions after login. Off by default
  // (self-host convenience); not wired to email verification yet.
  REQUIRE_EMAIL_VERIFICATION: z.enum(["true", "false"]).default("false"),
  // Retention tiers (see metrics/metric-tiers.ts). The hourly prune deletes raw HOST samples older than
  // METRICS_RAW_RETENTION_HOURS (default 26: a 24 h chart keeps full fidelity) and raw CONTAINER samples older than
  // METRICS_CONTAINER_RAW_RETENTION_HOURS (default 6: all the live charts need). The 1-minute rollups are kept
  // METRICS_ROLLUP_1M_RETENTION_HOURS (48), the 5-minute rollups METRICS_ROLLUP_RETENTION_DAYS (28); longer chart
  // ranges are served from those. Non-important heartbeats are kept HEARTBEAT_RETENTION_DAYS; important (status-change) ones 12 times that, never under 90 days.
  METRICS_RAW_RETENTION_HOURS: z.coerce.number().int().positive().optional(), // unset = 26; an explicit value also covers containers until the next variable is set
  METRICS_CONTAINER_RAW_RETENTION_HOURS: z.coerce.number().int().positive().optional(), // unset = 6 (or METRICS_RAW_RETENTION_HOURS when that is set)
  METRICS_ROLLUP_1M_RETENTION_HOURS: z.coerce.number().int().positive().default(48),
  HEARTBEAT_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  METRICS_ROLLUP_RETENTION_DAYS: z.coerce.number().int().positive().default(28),
  // Terminal (SUCCESS/FAILED/CANCELLED) deployment rows older than this are pruned — but only once they are
  // no longer rollback targets (no local tag, registry ref or digest), so the live version and recent
  // rollbackable images always survive. Each row can carry up to 64KB of logs, so this is the main bound.
  DEPLOYMENT_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  // Delivered/failed notification rows older than this are pruned (PENDING is never touched).
  NOTIFICATION_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  // Audit log is compliance-sensitive, so it is KEPT FOREVER by default; set > 0 days to opt into pruning.
  AUDIT_RETENTION_DAYS: z.coerce.number().int().nonnegative().default(0),
  // Host-port range the install-time allocator draws from when a template needs a published port.
  TUGRA_HOSTPORT_MIN: z.coerce.number().int().positive().default(20000),
  TUGRA_HOSTPORT_MAX: z.coerce.number().int().positive().default(45000),
  // App move (relocate an app + its volumes to another server). Each volume crosses the hub in bounded parts of this
  // many MiB: lower it when a fronting proxy caps request bodies (e.g. Cloudflare-proxied 100 MB). An out-of-range number
  // is CLAMPED to 32..1024 (validateEnv logs a warning) instead of refusing to boot; a non-number still fails closed.
  MOVE_PART_MIB: z.preprocess((v) => {
    const n = typeof v === "string" ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) ? clampPartMib(n) : v;
  }, z.coerce.number().int().min(MIN_PART_MIB).max(MAX_PART_MIB).default(DEFAULT_PART_MIB)),
  // Hub-wide cap on simultaneously relayed parts (memory-only relay); beyond it a part waits for a free seat.
  MOVE_MAX_CONCURRENT_RELAYS: z.coerce.number().int().min(1).max(16).default(2),
  // Migration volume stream v2 (Coolify/Dokploy -> Tugra volume data, streamed through the memory relay in parts).
  // Kill switch: false = the vx routes 404 and /targets advertises no `kind:"volume"` rows.
  // Converting a compose stack adopted in place into a Tugra compose app (POST /apps/:id/adopt-conversion): off until it has passed its
  // acceptance run with real data; the read-only preview is always available.
  ADOPT_CONVERT_ENABLED: z.string().regex(/^(true|false|1|0|on|off|yes|no)$/i, "expected true/false").default("false"),
  MIGRATION_VX_ENABLED: z.string().regex(/^(true|false|1|0|on|off|yes|no)$/i, "expected true/false").default("true"),
  // Raw (tar) MiB per part, clamped 32..512; the migrator's --part-mib must equal it.
  MIGRATION_VX_PART_MIB: z.coerce.number().int().min(32).max(512).default(128),
  // Raw bytes allowed per volume (default 256 GiB, ceiling 2 TiB) and the part-count ceiling (names are 5 digits).
  MIGRATION_VX_MAX_BYTES: z.coerce.number().int().positive().max(2048 * 1024 ** 3).default(256 * 1024 ** 3),
  MIGRATION_VX_MAX_PARTS: z.coerce.number().int().min(1).max(100_000).default(100_000),
  // No beat/commit for this long = the migrator is gone (the transfer becomes FAILED and resumable).
  MIGRATION_VX_STALE_MS: z.coerce.number().int().min(30_000).default(300_000),
  // A migration token slides 1 h at a time while a copy is in flight, but never lives longer than this in total.
  MIGRATION_TOKEN_MAX_LIFE_HOURS: z.coerce.number().int().min(1).max(336).default(72),
  // Relay seats for migration parts: its OWN pool, never shared with app moves.
  MIGRATION_RELAY_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  // Optional, opt-in: a signed remote template catalog. When CATALOG_SOURCE_URL is set the hub
  // periodically fetches it, verifies the ed25519 signature against CATALOG_PUBLISHER_KEY, and
  // overlays it onto the bundled catalog (offline-fallback to bundled when unset/unreachable/invalid).
  CATALOG_SOURCE_URL: z.string().url().optional(),
  CATALOG_PUBLISHER_KEY: z
    .string()
    .refine(isBase64Ed25519Spki, "CATALOG_PUBLISHER_KEY must be a base64-encoded ed25519 SPKI DER public key")
    .optional(),
  CATALOG_SYNC_INTERVAL_MIN: z.coerce.number().int().positive().default(60),
  // Signed self-update checks — ON by default (the one default-on outbound call besides telemetry). "0" is a
  // deployment-level HARD off (install.sh --no-update-checks): no defaults are injected, the scheduler never
  // starts, the panel-load refresh is inert, and the agent digest-pin falls back to the bare tag. "1"/unset = on.
  // The hub periodically fetches the signed release manifest (versions.json + a detached versions.json.sig),
  // verifies the ed25519 signature against UPDATE_PUBLISHER_KEY, and caches the latest published version so the
  // owner sees an "update available" status. The official URL + key are applied as defaults when the operator
  // set neither (see applyUpdateCheckDefaults); a custom pair (own build, mirror) is never touched.
  TUGRA_UPDATE_CHECKS: z.enum(["0", "1"]).optional(),
  UPDATE_MANIFEST_URL: z.string().url().optional(),
  UPDATE_PUBLISHER_KEY: z
    .string()
    .refine(isBase64Ed25519Spki, "UPDATE_PUBLISHER_KEY must be a base64-encoded ed25519 SPKI DER public key")
    .optional(),
  UPDATE_CHECK_INTERVAL_MIN: z.coerce.number().int().positive().default(60), // hourly
  UPDATE_CHANGELOG_URL: z.string().url().optional(),
  // Per-app "image update available" check for IMAGE apps: how often (minutes) each app's own server probes the
  // upstream registry for a moved tag. 0 = the whole feature is off (operator kill switch, no probing at all).
  IMAGE_UPDATE_CHECK_INTERVAL_MIN: z.coerce.number().int().min(0).default(360),
  // "on": an app also joins a network of its own project at its next deploy (applications/project-network.ts). The shared networks stay as
  // they are. Off by default; any other value is refused at boot.
  PROJECT_NETWORKS: z.enum(["on", "off"]).default("off"),
  // Signed-license entitlement. TUGRA_LICENSE is an optional signed license (EdDSA JWT) that unlocks the
  // Pro/Cloud edition — verified against Tugra's license public key, which is COMPILED IN (see
  // license/license-key.ts), NOT taken from the environment (an env-sourced trust anchor would let an
  // operator substitute their own key and self-sign). TUGRA_LICENSE_PUBLISHER_KEY is a DEV/TEST-ONLY key
  // override for local testing; it is ignored in production, so it can never be used to forge a license.
  TUGRA_LICENSE_PUBLISHER_KEY: z
    .string()
    .refine(isBase64Ed25519Spki, "TUGRA_LICENSE_PUBLISHER_KEY must be a base64-encoded ed25519 SPKI DER public key")
    .optional(),
  TUGRA_LICENSE: z.string().min(1).optional(),
  // Anonymous usage stats (ON by default, opt-out — a product decision; the one default-on outbound call,
  // deliberately exempt from the outbound guard). TUGRA_STATS is the DEPLOYMENT-level switch: "0" is a
  // HARD off (install.sh --no-stats / headless CI writes it) that overrides the owner-UI toggle and
  // stops the scheduler from ever starting; "1" or unset = on, with the owner-UI toggle (DB
  // telemetryEnabled) then governing at runtime. Only "0"/"1" are accepted so a typo fails fast at boot.
  // TUGRA_TELEMETRY is the older name of the same switch; either one set to "0" turns the stats off.
  TUGRA_STATS: z.enum(["0", "1"]).optional(),
  TUGRA_TELEMETRY: z.enum(["0", "1"]).optional(),
  // Where the anonymous stats are sent. Has a default so the stats are genuinely on-by-default (requiring an
  // operator to set it would make it opt-in). Override to self-host the receiver or to point at a mirror;
  // an unreachable endpoint just skips the round (the sender never throws, never blocks a deploy).
  TUGRA_STATS_URL: z.string().url().default("https://api.tugra.io/v1/hubs/report"),
  TUGRA_TELEMETRY_URL: z.string().url().optional(), // older name; wins over TUGRA_STATS_URL when set
  // How often (minutes) the anonymous stats are sent. Default daily. The first send runs ~1 min after boot.
  TUGRA_STATS_INTERVAL_MIN: z.coerce.number().int().positive().default(1440),
  TUGRA_TELEMETRY_INTERVAL_MIN: z.coerce.number().int().positive().optional(), // older name; wins when set
  })
  // Fail closed: a stable command-signing identity is required anywhere that is
  // not EXPLICITLY development or test — including an unset NODE_ENV — so a live
  // hub never silently falls back to an ephemeral key.
  .superRefine((v, ctx) => {
    const lenient = v.NODE_ENV === "development" || v.NODE_ENV === "test";
    if (!lenient && !v.HUB_SIGNING_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["HUB_SIGNING_KEY"],
        message: "HUB_SIGNING_KEY is required unless NODE_ENV is development or test (fail-closed)",
      });
    }
    if (v.HUB_HA === "1" && (v.HUB_HA_PORT ?? HA_PORT_DEFAULT) === v.HUB_PORT) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["HUB_HA_PORT"], message: "HUB_HA_PORT must differ from HUB_PORT" });
    }
    // Strict proxy trust with nothing to trust would silently collapse every source IP to the proxy address.
    if (v.HUB_TRUSTED_PROXY_STRICT === "true") {
      if (v.HUB_TRUSTED_PROXY !== "true") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["HUB_TRUSTED_PROXY_STRICT"],
          message: "HUB_TRUSTED_PROXY_STRICT=true requires HUB_TRUSTED_PROXY=true",
        });
      }
      const cidrs = (v.HUB_TRUSTED_PROXY_CIDRS ?? "")
        .split(",")
        .map((e) => e.trim())
        .filter((e) => e && isValidIpOrCidr(e));
      if (cidrs.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["HUB_TRUSTED_PROXY_CIDRS"],
          message: "HUB_TRUSTED_PROXY_STRICT=true requires HUB_TRUSTED_PROXY_CIDRS with at least one valid IP or CIDR",
        });
      }
    }
    // Cloudflare mode reads CF-Connecting-IP out of a forwarding chain it only believes when a trusted proxy is declared.
    if (v.HUB_TRUSTED_PROXY_CLOUDFLARE === "true" && v.HUB_TRUSTED_PROXY !== "true") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["HUB_TRUSTED_PROXY_CLOUDFLARE"],
        message: "HUB_TRUSTED_PROXY_CLOUDFLARE=true requires HUB_TRUSTED_PROXY=true",
      });
    }
    if (v.TUGRA_HOSTPORT_MIN >= v.TUGRA_HOSTPORT_MAX) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["TUGRA_HOSTPORT_MAX"],
        message: "TUGRA_HOSTPORT_MAX must be greater than TUGRA_HOSTPORT_MIN",
      });
    }
    // Fail closed: never sync an UNSIGNED remote catalog — a source URL requires a publisher key.
    if (v.CATALOG_SOURCE_URL && !v.CATALOG_PUBLISHER_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["CATALOG_PUBLISHER_KEY"],
        message: "CATALOG_PUBLISHER_KEY is required when CATALOG_SOURCE_URL is set (never sync an unsigned catalog)",
      });
    }
    // Fail closed: never check an UNSIGNED update manifest — a manifest URL requires a publisher key.
    if (v.UPDATE_MANIFEST_URL && !v.UPDATE_PUBLISHER_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["UPDATE_PUBLISHER_KEY"],
        message: "UPDATE_PUBLISHER_KEY is required when UPDATE_MANIFEST_URL is set (never check an unsigned manifest) — or set TUGRA_UPDATE_CHECKS=0 to turn checks off",
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** The official signed release manifest and the publisher key that signs it (built in so checks need no setup). */
export const OFFICIAL_UPDATE_MANIFEST_URL = "https://simeraycom.github.io/tugra/versions.json";
export const OFFICIAL_UPDATE_PUBLISHER_KEY = "MCowBQYDK2VwAyEA4+vvlIQS9SWHEKc0Fo1UD2ZW+DSl0AJA9hOK5NeiXBE=";

/**
 * Default-on update checks: inject the official manifest URL + publisher key ONLY when the operator set
 * NEITHER (an explicit pair — custom build, mirror — is never touched; a half pair keeps today's semantics:
 * URL-only fails closed in superRefine, key-only stays unconfigured) and TUGRA_UPDATE_CHECKS is not "0".
 * "0" is the hard off: the manifest pair is dropped entirely, so a half pair can no longer refuse the boot
 * that the refine's own message tells the operator to fix with TUGRA_UPDATE_CHECKS=0.
 * Pure; runs on the blank-stripped map BEFORE schema parse so the usual validators still apply.
 */
export function applyUpdateCheckDefaults(cleaned: Record<string, unknown>): Record<string, unknown> {
  if (cleaned.TUGRA_UPDATE_CHECKS === "0") {
    const { UPDATE_MANIFEST_URL: _url, UPDATE_PUBLISHER_KEY: _key, ...rest } = cleaned;
    return rest;
  }
  if (cleaned.UPDATE_MANIFEST_URL !== undefined || cleaned.UPDATE_PUBLISHER_KEY !== undefined) return cleaned;
  return {
    ...cleaned,
    UPDATE_MANIFEST_URL: OFFICIAL_UPDATE_MANIFEST_URL,
    UPDATE_PUBLISHER_KEY: OFFICIAL_UPDATE_PUBLISHER_KEY,
  };
}

export function validateEnv(config: Record<string, unknown>): Env {
  // Treat blank / whitespace-only values as UNSET before validation. An operator who copies
  // .env.example (which ships blank optional keys like ACME_EMAIL="" or UPDATE_MANIFEST_URL="") — or
  // forwards the whole .env into the container via compose `env_file` — would otherwise trip the
  // optional .email()/.url()/base64 validators, which reject "" instead of skipping it. A blank env
  // var universally means "not set" here; a blank REQUIRED key still fails closed (it becomes missing).
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    if (typeof v === "string" && v.trim() === "") continue;
    cleaned[k] = v;
  }
  const parsed = envSchema.safeParse(applyUpdateCheckDefaults(cleaned));
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const asked = Number(cleaned.MOVE_PART_MIB);
  if (cleaned.MOVE_PART_MIB !== undefined && Number.isFinite(asked) && asked !== parsed.data.MOVE_PART_MIB) {
    console.warn(`MOVE_PART_MIB=${String(cleaned.MOVE_PART_MIB)} is outside ${MIN_PART_MIB}..${MAX_PART_MIB}; using ${parsed.data.MOVE_PART_MIB}`);
  }
  return parsed.data;
}
