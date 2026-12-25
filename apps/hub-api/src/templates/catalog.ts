/**
 * Curated one-click templates. Each is a self-contained Docker Compose stack
 * (services + volumes + env in one YAML) so it reuses the existing COMPOSE
 * deploy path. `secrets` keys are filled with a random value on instantiate and
 * interpolated into the compose file via the deploy `--env-file`.
 */
import { randomBytes } from "node:crypto";
import generated from "./catalog.generated.json";
import { EXTRA_TEMPLATES } from "./catalog-extra";
import type { ConfigMount, ExposePort, FormField } from "./template-manifest";
import { TEMPLATE_META_OVERLAY, deriveBadges } from "./catalog-meta";

export type TemplateCategory =
  | "cms"
  | "automation"
  | "database"
  | "monitoring"
  | "tools"
  | "analytics"
  | "security"
  | "productivity"
  | "developer"
  | "ai"
  | "media"
  | "communication"
  | "finance";

export type SecretKind = "alnum" | "hex" | "base64" | "password-symbols";

/** A secret env key: a bare string (24-char alnum) or a typed descriptor. */
export type SecretSpec =
  | string
  | { key: string; kind?: SecretKind; len?: number };

export interface TemplateDef {
  slug: string;
  name: string;
  description: string;
  category: TemplateCategory;
  icon?: string; // emoji (curated only); web renders the vendored `logo` svg
  logo?: string; // /icons/<logo>.svg filename (no extension)
  documentation?: string; // upstream docs URL (shown as a ↗ link)
  composeFile: string;
  env?: Record<string, string>;
  secrets?: SecretSpec[]; // env keys auto-filled with a generated secret
  // Primary web service + its container port, for attaching a magic domain. Optional
  // override — when unset it is inferred from the compose file (first service with a
  // published port). Set it only when inference would pick the wrong service.
  web?: { service: string; port: number };
  // Rich install-time metadata emitted by the importer (v2). `exposure` lists the service ports the
  // install-time resolver should publish/route; `mounts` are config files to materialize; `variables`
  // are resolver-token env defaults. All optional/additive — the baked compose still works as-is.
  exposure?: ExposePort[];
  mounts?: ConfigMount[];
  variables?: Record<string, string>;
  // Values the person installing chooses, shown in the install form (a generated secret is declared in `secrets` instead).
  fields?: FormField[];
}

/** Public metadata for the gallery — never exposes composeFile or secrets. The presentation fields
 *  (tagline/tags/featured/badges) are optional and come from the curated overlay + a build-time badge derive. */
export interface TemplateMeta {
  slug: string;
  name: string;
  description: string;
  category: TemplateCategory;
  icon?: string;
  logo?: string;
  documentation?: string;
  tagline?: string; // short one-liner (curated overlay)
  tags?: string[]; // extra search terms (curated overlay)
  featured?: boolean; // show in the Featured shelf (curated overlay)
  badges?: string[]; // capability badges (curated + derived, e.g. "db")
}

/** Node-RED's settings file. Written without `${...}`: the deploy fills those in from the app's env. */
const NODE_RED_SETTINGS = `const crypto = require("crypto");
const password = process.env.NODE_RED_ADMIN_PASSWORD || "";
const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();
const admin = { username: "admin", permissions: "*" };
const matches = (name, given) => !!password && name === admin.username && crypto.timingSafeEqual(digest(given), digest(password));
module.exports = {
  flowFile: "flows.json",
  adminAuth: {
    type: "credentials",
    users: (name) => Promise.resolve(name === admin.username ? admin : null),
    authenticate: (name, given) => Promise.resolve(matches(name, given) ? admin : null),
  },
};
`;

/** Hand-curated, host-port'd templates — these win over generated on slug clash. */
const CURATED: Record<string, TemplateDef> = {
  wordpress: {
    slug: "wordpress",
    name: "WordPress",
    description: "WordPress CMS with a MariaDB database.",
    category: "cms",
    icon: "📰",
    secrets: ["DB_PASSWORD", "DB_ROOT_PASSWORD"],
    composeFile: `services:
  wordpress:
    image: wordpress:6
    restart: unless-stopped
    depends_on:
      - db
    ports:
      - "8080:80"
    environment:
      WORDPRESS_DB_HOST: db
      WORDPRESS_DB_USER: wordpress
      WORDPRESS_DB_PASSWORD: \${DB_PASSWORD}
      WORDPRESS_DB_NAME: wordpress
    volumes:
      - wp_data:/var/www/html
  db:
    image: mariadb:11
    restart: unless-stopped
    environment:
      MARIADB_DATABASE: wordpress
      MARIADB_USER: wordpress
      MARIADB_PASSWORD: \${DB_PASSWORD}
      MARIADB_ROOT_PASSWORD: \${DB_ROOT_PASSWORD}
    volumes:
      - db_data:/var/lib/mysql
volumes:
  wp_data:
  db_data:
`,
  },
  redis: {
    slug: "redis",
    name: "Redis",
    description: "Redis in-memory data store, password-protected via a mounted redis.conf.",
    category: "database",
    icon: "🧠",
    secrets: ["REDIS_PASSWORD"],
    // A config file materialized + bind-mounted read-only at deploy. `${REDIS_PASSWORD}` stays a
    // placeholder at rest (in configMounts) and is resolved from the app's env when the file is written.
    mounts: [
      {
        serviceName: "redis",
        target: "/usr/local/etc/redis/redis.conf",
        content: "appendonly yes\nrequirepass ${REDIS_PASSWORD}\n",
        mode: "0644",
      },
    ],
    composeFile: `services:
  redis:
    image: redis:7
    restart: unless-stopped
    command: redis-server /usr/local/etc/redis/redis.conf
    volumes:
      - redis_data:/data
volumes:
  redis_data:
`,
  },
  ghost: {
    slug: "ghost",
    name: "Ghost",
    description: "Ghost publishing platform with a MySQL database.",
    category: "cms",
    icon: "👻",
    secrets: ["DB_PASSWORD", "DB_ROOT_PASSWORD"],
    composeFile: `services:
  ghost:
    image: ghost:5
    restart: unless-stopped
    depends_on:
      - db
    ports:
      - "2368:2368"
    environment:
      database__client: mysql
      database__connection__host: db
      database__connection__user: ghost
      database__connection__password: \${DB_PASSWORD}
      database__connection__database: ghost
    volumes:
      - ghost_data:/var/lib/ghost/content
  db:
    image: mysql:8
    restart: unless-stopped
    environment:
      MYSQL_DATABASE: ghost
      MYSQL_USER: ghost
      MYSQL_PASSWORD: \${DB_PASSWORD}
      MYSQL_ROOT_PASSWORD: \${DB_ROOT_PASSWORD}
    volumes:
      - ghost_db:/var/lib/mysql
volumes:
  ghost_data:
  ghost_db:
`,
  },
  n8n: {
    slug: "n8n",
    name: "n8n",
    description: "Workflow automation tool.",
    category: "automation",
    icon: "🔗",
    secrets: ["N8N_ENCRYPTION_KEY"],
    composeFile: `services:
  n8n:
    image: n8nio/n8n:latest
    restart: unless-stopped
    ports:
      - "5678:5678"
    environment:
      N8N_ENCRYPTION_KEY: \${N8N_ENCRYPTION_KEY}
    volumes:
      - n8n_data:/home/node/.n8n
volumes:
  n8n_data:
`,
  },
  "uptime-kuma": {
    slug: "uptime-kuma",
    name: "Uptime Kuma",
    description: "Self-hosted uptime monitoring.",
    category: "monitoring",
    icon: "📈",
    composeFile: `services:
  uptime-kuma:
    image: louislam/uptime-kuma:1
    restart: unless-stopped
    ports:
      - "3001:3001"
    volumes:
      - uptime_data:/app/data
volumes:
  uptime_data:
`,
  },
  adminer: {
    slug: "adminer",
    name: "Adminer",
    description: "Lightweight database management UI.",
    category: "tools",
    icon: "🗄️",
    composeFile: `services:
  adminer:
    image: adminer:4
    restart: unless-stopped
    ports:
      - "8081:8080"
`,
  },
  pocketbase: {
    slug: "pocketbase",
    name: "PocketBase",
    description: "Open-source backend in one file (SQLite, auth, realtime).",
    category: "developer",
    icon: "🪶",
    composeFile: `services:
  pocketbase:
    image: ghcr.io/muchobien/pocketbase:latest
    restart: unless-stopped
    ports:
      - "8090:8090"
    volumes:
      - pb_data:/pb_data
volumes:
  pb_data:
`,
  },
  gitea: {
    slug: "gitea",
    name: "Gitea",
    description: "Lightweight self-hosted Git service (SQLite).",
    category: "developer",
    icon: "🍵",
    composeFile: `services:
  gitea:
    image: gitea/gitea:1
    restart: unless-stopped
    environment:
      GITEA__database__DB_TYPE: sqlite3
    ports:
      - "3030:3000"
    volumes:
      - gitea_data:/data
volumes:
  gitea_data:
`,
  },
  directus: {
    slug: "directus",
    name: "Directus",
    description: "Headless CMS and data platform on Postgres.",
    category: "developer",
    icon: "🧩",
    secrets: ["KEY", "SECRET", "DB_PASSWORD"],
    composeFile: `services:
  directus:
    image: directus/directus:11
    restart: unless-stopped
    depends_on:
      - db
    ports:
      - "8055:8055"
    environment:
      KEY: \${KEY}
      SECRET: \${SECRET}
      DB_CLIENT: pg
      DB_HOST: db
      DB_PORT: 5432
      DB_DATABASE: directus
      DB_USER: directus
      DB_PASSWORD: \${DB_PASSWORD}
    volumes:
      - directus_uploads:/directus/uploads
  db:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: directus
      POSTGRES_USER: directus
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes:
      - directus_db:/var/lib/postgresql/data
volumes:
  directus_uploads:
  directus_db:
`,
  },
  umami: {
    slug: "umami",
    name: "Umami",
    description: "Privacy-friendly web analytics on Postgres.",
    category: "analytics",
    icon: "📊",
    secrets: ["DB_PASSWORD", "APP_SECRET"],
    composeFile: `services:
  umami:
    image: ghcr.io/umami-software/umami:postgresql-latest
    restart: unless-stopped
    depends_on:
      - db
    ports:
      - "3002:3000"
    environment:
      DATABASE_URL: postgresql://umami:\${DB_PASSWORD}@db:5432/umami
      DATABASE_TYPE: postgresql
      APP_SECRET: \${APP_SECRET}
  db:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: umami
      POSTGRES_USER: umami
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes:
      - umami_db:/var/lib/postgresql/data
volumes:
  umami_db:
`,
  },
  metabase: {
    slug: "metabase",
    name: "Metabase",
    description: "Business intelligence and dashboards (embedded H2).",
    category: "analytics",
    icon: "📈",
    composeFile: `services:
  metabase:
    image: metabase/metabase:latest
    restart: unless-stopped
    ports:
      - "3003:3000"
    environment:
      MB_DB_FILE: /metabase-data/metabase.db
    volumes:
      - metabase_data:/metabase-data
volumes:
  metabase_data:
`,
  },
  matomo: {
    slug: "matomo",
    name: "Matomo",
    description: "Open web analytics platform with a MariaDB database.",
    category: "analytics",
    icon: "🧮",
    secrets: ["DB_PASSWORD", "DB_ROOT_PASSWORD"],
    composeFile: `services:
  matomo:
    image: matomo:5
    restart: unless-stopped
    depends_on:
      - db
    ports:
      - "8082:80"
    environment:
      MATOMO_DATABASE_HOST: db
      MATOMO_DATABASE_USERNAME: matomo
      MATOMO_DATABASE_PASSWORD: \${DB_PASSWORD}
      MATOMO_DATABASE_DBNAME: matomo
    volumes:
      - matomo_data:/var/www/html
  db:
    image: mariadb:11
    restart: unless-stopped
    environment:
      MARIADB_DATABASE: matomo
      MARIADB_USER: matomo
      MARIADB_PASSWORD: \${DB_PASSWORD}
      MARIADB_ROOT_PASSWORD: \${DB_ROOT_PASSWORD}
    volumes:
      - matomo_db:/var/lib/mysql
volumes:
  matomo_data:
  matomo_db:
`,
  },
  grafana: {
    slug: "grafana",
    name: "Grafana",
    description: "Metrics and observability dashboards.",
    category: "monitoring",
    icon: "📉",
    secrets: ["GF_ADMIN_PASSWORD"],
    composeFile: `services:
  grafana:
    image: grafana/grafana:11
    restart: unless-stopped
    ports:
      - "3004:3000"
    environment:
      GF_SECURITY_ADMIN_PASSWORD: \${GF_ADMIN_PASSWORD}
    volumes:
      - grafana_data:/var/lib/grafana
volumes:
  grafana_data:
`,
  },
  vaultwarden: {
    slug: "vaultwarden",
    name: "Vaultwarden",
    description: "Lightweight Bitwarden-compatible password manager.",
    category: "security",
    icon: "🔐",
    secrets: ["ADMIN_TOKEN"],
    composeFile: `services:
  vaultwarden:
    image: vaultwarden/server:latest
    restart: unless-stopped
    ports:
      - "8083:80"
    environment:
      ADMIN_TOKEN: \${ADMIN_TOKEN}
    volumes:
      - vw_data:/data
volumes:
  vw_data:
`,
  },
  minio: {
    slug: "minio",
    name: "MinIO",
    description: "S3-compatible object storage.",
    category: "security",
    icon: "🪣",
    secrets: ["MINIO_ROOT_PASSWORD"],
    composeFile: `services:
  minio:
    image: ghcr.io/coollabsio/minio:RELEASE.2025-10-15T17-29-55Z
    restart: unless-stopped
    command: server /data --console-address ":9001"
    ports:
      - "9100:9000"
      - "9101:9001"
    environment:
      MINIO_ROOT_USER: minioadmin
      MINIO_ROOT_PASSWORD: \${MINIO_ROOT_PASSWORD}
    volumes:
      - minio_data:/data
volumes:
  minio_data:
`,
  },
  nextcloud: {
    slug: "nextcloud",
    name: "Nextcloud",
    description: "Self-hosted files, calendar and collaboration suite.",
    category: "productivity",
    icon: "☁️",
    secrets: ["DB_PASSWORD", "DB_ROOT_PASSWORD"],
    composeFile: `services:
  nextcloud:
    image: nextcloud:30-apache
    restart: unless-stopped
    depends_on:
      - db
    ports:
      - "8084:80"
    environment:
      MYSQL_HOST: db
      MYSQL_DATABASE: nextcloud
      MYSQL_USER: nextcloud
      MYSQL_PASSWORD: \${DB_PASSWORD}
    volumes:
      - nc_data:/var/www/html
  db:
    image: mariadb:11
    restart: unless-stopped
    environment:
      MARIADB_DATABASE: nextcloud
      MARIADB_USER: nextcloud
      MARIADB_PASSWORD: \${DB_PASSWORD}
      MARIADB_ROOT_PASSWORD: \${DB_ROOT_PASSWORD}
    volumes:
      - nc_db:/var/lib/mysql
volumes:
  nc_data:
  nc_db:
`,
  },
  jellyfin: {
    slug: "jellyfin",
    name: "Jellyfin",
    description: "Free software media server for your movies and music.",
    category: "productivity",
    icon: "🎬",
    composeFile: `services:
  jellyfin:
    image: jellyfin/jellyfin:latest
    restart: unless-stopped
    ports:
      - "8096:8096"
    volumes:
      - jellyfin_config:/config
      - jellyfin_cache:/cache
      - jellyfin_media:/media
volumes:
  jellyfin_config:
  jellyfin_cache:
  jellyfin_media:
`,
  },
  excalidraw: {
    slug: "excalidraw",
    name: "Excalidraw",
    description: "Virtual whiteboard for sketching hand-drawn diagrams.",
    category: "productivity",
    icon: "✏️",
    composeFile: `services:
  excalidraw:
    image: excalidraw/excalidraw:latest
    restart: unless-stopped
    ports:
      - "8085:80"
`,
  },
  mealie: {
    slug: "mealie",
    name: "Mealie",
    description: "Self-hosted recipe manager and meal planner. Change the initial password before you publish it. Reachable only from the server until you publish it.",
    category: "productivity",
    icon: "🍲",
    exposure: [{ serviceName: "mealie", containerPort: 9000, defaultMode: "hostPort", public: false, loopback: true }],
    composeFile: `services:
  mealie:
    image: ghcr.io/mealie-recipes/mealie:latest
    restart: unless-stopped
    ports:
      - host_ip: "127.0.0.1"
        published: "9925"
        target: 9000
    environment:
      ALLOW_SIGNUP: "false"
    volumes:
      - mealie_data:/app/data
volumes:
  mealie_data:
`,
  },
  wikijs: {
    slug: "wikijs",
    name: "Wiki.js",
    description: "Modern, powerful wiki on a Postgres database.",
    category: "cms",
    icon: "📚",
    secrets: ["DB_PASSWORD"],
    composeFile: `services:
  wiki:
    image: requarks/wiki:2
    restart: unless-stopped
    depends_on:
      - db
    ports:
      - "3005:3000"
    environment:
      DB_TYPE: postgres
      DB_HOST: db
      DB_PORT: 5432
      DB_USER: wiki
      DB_PASS: \${DB_PASSWORD}
      DB_NAME: wiki
  db:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: wiki
      POSTGRES_USER: wiki
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes:
      - wiki_db:/var/lib/postgresql/data
volumes:
  wiki_db:
`,
  },
  "node-red": {
    slug: "node-red",
    name: "Node-RED",
    description: "Low-code flow editor for event-driven automation. Sign in as admin with the generated password.",
    category: "automation",
    icon: "🔴",
    secrets: ["NODE_RED_ADMIN_PASSWORD"],
    // This settings file makes the editor and the admin API ask for a sign-in.
    mounts: [
      {
        serviceName: "node-red",
        target: "/data/settings.js",
        content: NODE_RED_SETTINGS,
        mode: "0644",
      },
    ],
    composeFile: `services:
  node-red:
    image: nodered/node-red:latest
    restart: unless-stopped
    ports:
      - "1880:1880"
    environment:
      NODE_RED_ADMIN_PASSWORD: \${NODE_RED_ADMIN_PASSWORD}
    volumes:
      - nodered_data:/data
volumes:
  nodered_data:
`,
  },

  // ── Home-cloud flagships (CasaOS parity — smart home, network, documents, photos, cameras) ──
  "home-assistant": {
    slug: "home-assistant",
    name: "Home Assistant",
    description: "Open-source smart-home hub that controls your lights, sensors and devices locally. Create your owner account on first open.",
    category: "automation",
    icon: "🏠",
    documentation: "https://www.home-assistant.io/docs/",
    composeFile: `services:
  homeassistant:
    image: ghcr.io/home-assistant/home-assistant:stable
    restart: unless-stopped
    ports:
      - "8123:8123"
    environment:
      TZ: UTC
    volumes:
      - ha_config:/config
volumes:
  ha_config:
`,
    web: { service: "homeassistant", port: 8123 },
  },
  adguard: {
    slug: "adguard",
    name: "AdGuard Home",
    description: "Network-wide DNS ad & tracker blocker. Finish setup on the exposed web port, then point your devices' DNS at this server (port 53).",
    category: "security",
    icon: "🛡️",
    documentation: "https://github.com/AdguardTeam/AdGuardHome/wiki",
    composeFile: `services:
  adguardhome:
    image: adguard/adguardhome:latest
    restart: unless-stopped
    ports:
      - "3000:3000"
      - "53:53/tcp"
      - "53:53/udp"
    volumes:
      - adguard_work:/opt/adguardhome/work
      - adguard_conf:/opt/adguardhome/conf
volumes:
  adguard_work:
  adguard_conf:
`,
    web: { service: "adguardhome", port: 3000 },
  },
  paperless: {
    slug: "paperless",
    name: "Paperless-ngx",
    description: "Scan, index and archive your documents, fully full-text searchable. Sign in as admin with the generated password.",
    category: "productivity",
    icon: "📄",
    documentation: "https://docs.paperless-ngx.com/",
    secrets: ["PAPERLESS_SECRET_KEY", "PAPERLESS_ADMIN_PASSWORD"],
    composeFile: `services:
  paperless:
    image: ghcr.io/paperless-ngx/paperless-ngx:latest
    restart: unless-stopped
    depends_on:
      - broker
    ports:
      - "8000:8000"
    environment:
      PAPERLESS_REDIS: redis://broker:6379
      PAPERLESS_SECRET_KEY: \${PAPERLESS_SECRET_KEY}
      PAPERLESS_ADMIN_USER: admin
      PAPERLESS_ADMIN_PASSWORD: \${PAPERLESS_ADMIN_PASSWORD}
    volumes:
      - paperless_data:/usr/src/paperless/data
      - paperless_media:/usr/src/paperless/media
  broker:
    image: redis:7
    restart: unless-stopped
    volumes:
      - paperless_redis:/data
volumes:
  paperless_data:
  paperless_media:
  paperless_redis:
`,
    web: { service: "paperless", port: 8000 },
  },
  photoprism: {
    slug: "photoprism",
    name: "PhotoPrism",
    description: "AI-powered photo gallery to browse, organize and share your pictures. Sign in as admin with the generated password.",
    category: "media",
    icon: "📷",
    documentation: "https://docs.photoprism.app/",
    secrets: ["PHOTOPRISM_ADMIN_PASSWORD"],
    composeFile: `services:
  photoprism:
    image: photoprism/photoprism:latest
    restart: unless-stopped
    ports:
      - "2342:2342"
    environment:
      PHOTOPRISM_ADMIN_USER: admin
      PHOTOPRISM_ADMIN_PASSWORD: \${PHOTOPRISM_ADMIN_PASSWORD}
      PHOTOPRISM_HTTP_PORT: "2342"
    volumes:
      - photoprism_storage:/photoprism/storage
      - photoprism_originals:/photoprism/originals
volumes:
  photoprism_storage:
  photoprism_originals:
`,
    web: { service: "photoprism", port: 2342 },
  },
  frigate: {
    slug: "frigate",
    name: "Frigate NVR",
    description: "Local network video recorder with real-time AI object detection for your security cameras. Sign in as admin with the password in the first-start log; add cameras by editing /config/config.yml.",
    category: "media",
    icon: "🎥",
    documentation: "https://docs.frigate.video/",
    // Frigate refuses to start without a config file; seed a minimal one so it boots straight to the UI.
    mounts: [
      {
        serviceName: "frigate",
        target: "/config/config.yml",
        // TLS ends at the proxy, which talks plain HTTP to the sign-in port.
        content: "mqtt:\n  enabled: False\ntls:\n  enabled: False\n",
        mode: "0644",
      },
    ],
    composeFile: `services:
  frigate:
    image: ghcr.io/blakeblackshear/frigate:stable
    restart: unless-stopped
    shm_size: "128mb"
    ports:
      - "8971:8971"
    volumes:
      - frigate_config:/config
      - frigate_media:/media/frigate
volumes:
  frigate_config:
  frigate_media:
`,
    web: { service: "frigate", port: 8971 },
  },
};

/** Bundled bulk catalog: the importer's generated set plus the hand-written templates (catalog-extra.ts).
 *  A hand-written slug never clashes with a generated one (the spec checks), so the order is only a safeguard. */
const GENERATED: Record<string, TemplateDef> = {
  ...(generated as unknown as { templates: Record<string, TemplateDef> }).templates,
  ...EXTRA_TEMPLATES,
};

/** The BUNDLED generated (non-curated) template for a slug, or undefined. A curated slug always wins in the assembled
 *  catalog, so it is never returned here: the importer links a service to a template for its logo/search only when the
 *  template is a plain generated one (no curated `web` routing override). */
export function generatedOnlyTemplate(slug: string): TemplateDef | undefined {
  if (!Object.prototype.hasOwnProperty.call(GENERATED, slug) || Object.prototype.hasOwnProperty.call(CURATED, slug)) return undefined;
  return GENERATED[slug];
}

/**
 * Assemble the full catalog: bundled generated bulk, overlaid by a (signed, verified) `remote` set,
 * with the curated overrides ALWAYS winning. Precedence (last wins): generated < remote < curated —
 * so a remote catalog can override a generated template or add new ones, but can never shadow a
 * hand-curated slug. The DB-backed catalog service passes the verified remote templates here.
 */
export function buildCatalog(remote: Record<string, TemplateDef> = {}): Record<string, TemplateDef> {
  return { ...GENERATED, ...remote, ...CURATED };
}

/** Full BUNDLED catalog (no remote overlay) — the always-present offline base. */
export const TEMPLATES: Record<string, TemplateDef> = buildCatalog();

/** Gallery metadata for a set of templates (no composeFile / secrets). Defaults to the bundled set. Merges the
 *  curated presentation overlay (tagline/tags/featured) and derives capability badges from the compose at build
 *  time — so the store gets richer data without the raw compose ever leaving the server. */
export function templateMetaList(catalog: Record<string, TemplateDef> = TEMPLATES): TemplateMeta[] {
  return Object.values(catalog).map((tpl) => {
    const o = TEMPLATE_META_OVERLAY[tpl.slug];
    const badges = uniq([...(o?.badges ?? []), ...deriveBadges(tpl.composeFile)]);
    const meta: TemplateMeta = {
      slug: tpl.slug,
      name: tpl.name,
      description: tpl.description,
      category: tpl.category,
      icon: tpl.icon,
      logo: tpl.logo,
      documentation: tpl.documentation,
    };
    if (o?.tagline) meta.tagline = o.tagline;
    if (o?.tags?.length) meta.tags = o.tags;
    if (o?.featured) meta.featured = true;
    if (badges.length) meta.badges = badges;
    return meta;
  });
}

function uniq(xs: string[]): string[] {
  return [...new Set(xs)];
}

const SECRET_SYMBOLS = "!@#$%^&*-_=+";

/** A random secret value. Default: 24-char URL/password-safe alphanumeric. */
export function genSecret(kind: SecretKind = "alnum", len = 24): string {
  const n = Math.max(len, 8);
  if (kind === "hex") return randomBytes(Math.ceil(n / 2) + 1).toString("hex").slice(0, n);
  if (kind === "base64") return randomBytes(n).toString("base64url").slice(0, n);
  const alnum = randomBytes(n * 2).toString("base64url").replace(/[^a-zA-Z0-9]/g, "");
  if (kind === "password-symbols") {
    const sym =
      SECRET_SYMBOLS[randomBytes(1)[0] % SECRET_SYMBOLS.length] +
      SECRET_SYMBOLS[randomBytes(1)[0] % SECRET_SYMBOLS.length];
    return alnum.slice(0, Math.max(n - 2, 6)) + sym;
  }
  return alnum.slice(0, n);
}

/** Resolve a template's env: static defaults + a freshly generated value per secret. */
export function buildTemplateEnv(tpl: TemplateDef): Record<string, string> {
  const env: Record<string, string> = { ...(tpl.env ?? {}) };
  for (const s of tpl.secrets ?? []) {
    if (typeof s === "string") env[s] = genSecret();
    else env[s.key] = genSecret(s.kind ?? "alnum", s.len ?? 24);
  }
  return env;
}
