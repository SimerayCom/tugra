import { parse } from "yaml";
import { composeOpenPorts } from "../deploy/compose-open-ports";
import { inferComposeWeb } from "../deploy/compose-web";
import { TEMPLATES, type TemplateDef } from "./catalog";
import generated from "./catalog.generated.json";
import { ACCESS_RULES, LOCAL_NOTE, applyAccessRules, type AccessTemplate } from "./import-access";
import { rewriteHostPorts, substituteSelfUrls } from "./install-compose";
import { toManifest } from "./template-manifest";
import { resolveVariables } from "./template-resolver";

// A template that publishes a port on every address of the server has to say how its sign-in works. A new template
// fails here until it is either given a generated credential, kept on loopback, or listed below with its reason.

const words = (s: string): string[] => s.trim().split(/\s+/);

/** `slug:KEY` - the generated credential that guards the app; the test checks a publishing service really receives it. */
const GENERATED_SIGN_IN: Record<string, string> = Object.fromEntries(
  words(`
    ackee:ACKEE_PASSWORD anythingllm:PASSWORD_AUTHTOKEN arangodb:ARANGO_ROOT_PASSWORD argilla:PASSWORD_ARGILLA autobase:PASSWORD_UI
    bluesky-pds:PASSWORD_ADMIN browserless:PASSWORD_BROWSERLESS bugsink:PASSWORD_BUGSINK cap-captcha:PASSWORD_ADMIN
    chhoto-url:CHHOTO_PASSWORD code-server:PASSWORD_64_PASSWORDCODESERVER convex:HEX_64_SECRET couchdb:COUCHDB_PASSWORD
    cube:CUBEJS_API_SECRET dbgate:DBGATE_PASSWORD denoKV:PASSWORD_DENOKV directus-with-postgresql:PASSWORD_ADMIN
    dolibarr:PASSWORD_DOLIBARR drizzle-gateway:PASSWORD_DRIZZLE duplicati:PASSWORD_WEB elasticsearch:PASSWORD_ELASTICSEARCH
    electricsql:PASSWORD_64_ELECTRIC emqx:EMQX_DASHBOARD_PASSWORD emqx-enterprise:PASSWORD_EMQX esphome:PASSWORD_ADMIN
    espocrm:PASSWORD_ADMIN etherpad:ETHERPAD_ADMIN_PASSWORD evolution-api:PASSWORD_AUTHENTICATIONAPIKEY
    flame:FLAME_PASSWORD foundryvtt:FOUNDRY_ADMIN freescout:PASSWORD_ADMIN gitlab:PASSWORD_GITLAB gotenberg:PASSWORD_GOTENBERG
    gotify:PASSWORD_GOTIFY gowa:PASSWORD_GOWA grafana:GF_ADMIN_PASSWORD grafana-with-postgresql:PASSWORD_GRAFANA
    hasura:HASURA_ADMIN_SECRET influxdb:INFLUX_PASSWORD keycloak:PASSWORD_ADMIN
    keycloak-with-postgres:PASSWORD_ADMIN kimai:PASSWORD_ADMINPASS labelstudio:PASSWORD_LABELSTUDIO langflow:PASSWORD_LANGFLOW
    langfuse:PASSWORD_LANGFUSE libreoffice:PASSWORD_LIBREOFFICE limesurvey:PASSWORD_ADMIN linkding:PASSWORD_LINKDING
    linkding-plus:PASSWORD_LINKDING litellm:LITELLM_KEY lldap:LLDAP_ADMIN_PASSWORD lobe-chat:PASSWORD_ACCESSCODE
    localai:LOCALAI_API_KEY mailpit:MAILPIT_PASSWORD marimo:PASSWORD_MARIMO matrix-synapse-with-postgresql:PASSWORD_ADMIN
    matrix-synapse-with-sqlite:PASSWORD_ADMIN meilisearch:PASSWORD_MEILISEARCH miniflux:PASSWORD_64_ADMIN
    minio:MINIO_ROOT_PASSWORD mongo-express:MONGO_EXPRESS_PASSWORD moodle:PASSWORD_MOODLE mosquitto:PASSWORD_MOSQUITTO
    neo4j:NEO4J_PASSWORD node-red:NODE_RED_ADMIN_PASSWORD observium:PASSWORD_OBSERVIUMADMIN onedev:PASSWORD_ONEDEV
    onlyoffice:ONLYOFFICE_JWT_SECRET openclaw:PASSWORD_OPENCLAW openobserve:PASSWORD_OPENOBSERVE
    osticket:PASSWORD_OSTICKETADMINPASS owncast:OWNCAST_ADMIN_PASSWORD owncloud:PASSWORD_OWNCLOUD
    paperless:PAPERLESS_ADMIN_PASSWORD pgweb:PGWEB_PASSWORD photoprism:PHOTOPRISM_ADMIN_PASSWORD pi-hole:PASSWORD_PIHOLE
    pinchflat:PINCHFLAT_PASSWORD planka:PLANKA_ADMIN_PASSWORD prestashop:PS_ADMIN_PASSWORD proxyscotch:PASSWORD_TOKEN
    qdrant:PASSWORD_QDRANTAPIKEY rabbitmq:PASSWORD_RABBITMQ rivet-engine:BASE64_TOKEN rstudio:RSTUDIO_PASSWORD
    ryot:PASSWORD_64_RYOT seafile:PASSWORD_ADMIN sessy:PASSWORD_SESSY shlink:BASE64_SHLINKAPIKEY
    silverbullet:PASSWORD_SILVERBULLET siyuan:PASSWORD_SIYUAN soketi:REALBASE64_64_SOKETISECRET statping-ng:STATPING_PASSWORD
    surrealdb:SURREAL_PASSWORD tolgee:PASSWORD_TOLGEE traggo:TRAGGO_PASSWORD transmission:PASSWORD_ADMIN
    unleash-with-postgresql:PASSWORD_UNLEASH unleash-without-database:PASSWORD_UNLEASH unstructured:PASSWORD_APIKEY
    vaultwarden:ADMIN_TOKEN victoriametrics:VM_PASSWORD weaviate:PASSWORD_APIKEYS weblate:PASSWORD_WEBLATE
    wireguard-easy:PASSWORD_ADMIN yourls:YOURLS_PASSWORD
  `).map((entry) => entry.split(":") as [string, string]),
);

/** Compose refuses to start until the person installing sets this value. */
const REQUIRED_FROM_USER: Record<string, string> = { pgadmin: "PGADMIN_DEFAULT_PASSWORD", typesense: "TYPESENSE_API_KEY" };

/** Why a template may publish a port without a credential from the catalog. One entry per slug. */
const LISTED: Record<string, string[]> = {
  "the app creates its accounts on its own screens, or prints a first password in its log": words(`
    activepieces actualbudget affine audiobookshelf authentik beszel bookstack budibase cap castopod chatwoot checkmate
    cloudbeaver cockpit codimd databasus directus docmost documenso docuseal docuseal-with-postgres easyappointments emby
    faraday fider filebrowser firefly-iii flowise flowise-with-databases forgejo forgejo-with-mariadb forgejo-with-mysql
    forgejo-with-postgresql formbricks freshrss freshrss-with-mariadb freshrss-with-mysql freshrss-with-postgresql frigate
    getoutline ghost ghostfolio gitea gitea-with-mariadb gitea-with-mysql gitea-with-postgresql glitchtip goatcounter gogs
    gramps-web grist hatchet healthchecks heyform home-assistant homebox hoppscotch immich infisical jellyfin jellyseerr
    jenkins joomla-with-mariadb joplin jupyter-notebook-python karakeep kavita komga leantime librechat linkstack
    linkwarden listmonk lowcoder matomo mattermost mediawiki memos metabase metamcp n8n n8n-with-postgres-and-worker
    n8n-with-postgresql navidrome nextcloud nextcloud-with-mariadb nextcloud-with-mysql nextcloud-with-postgres nocodb
    octoprint once-campfire open-webui orangehrm organizr overseerr paymenter penpot penpot-with-s3 photoview pingvin-share
    plane plausible plex plunk pocket-id pocket-id-with-postgresql pocketbase portainer prowlarr qbittorrent radarr rallly
    readeck redmine rocketchat sftpgo slash sonarr sparkyfitness statusnook strapi sure tandoor teable traccar trigger
    triliumnext twenty twofauth umami uptime-kuma uptime-kuma-with-mariadb uptime-kuma-with-mysql vikunja
    vikunja-with-postgresql wakapi wallos wekan wikijs wordpress yamtrack yamtrack-with-postgresql zipline answer
    appsmith baikal baserow bytestash dokuwiki drupal grav tautulli gokapi trailbase convertx
  adguard jellystat nexus nexus-arm
  `),
  "the sign-in is the one of the database, mail or chat server it connects to": words(`adminer elasticsearch-with-kibana phpmyadmin roundcube element-web shlink-web-client`),
  "stateless tool that keeps no data of the owner": words(`
    bento-pdf cyberchef drawio excalidraw imgcompress it-tools kokoro-tts kroki librespeed libretranslate openspeedtest
    plantuml redlib stirling-pdf swagger-ui tika vert whisper-asr whoami whoogle
  `),
  "public by design: visitors send or share their own content, administration has its own credential or none exists": words(`
    cryptgeon homer jitsi microbin pairdrop privatebin psitransfer
  `),
  "game server: players connect with the game client": words(`minecraft palworld satisfactory terraria-server`),
  "kept as imported": words(`
    alexandrie cloudreve ente-photos-with-s3 fizzy grimmory hermes-agent-with-webui homarr martin
    mindsdb mixpost neon-ws-proxy newapi next-image-transformation nitropage nitropage-with-postgresql nodebb ntfy odoo
    ollama-with-open-webui onetimesecret open-archiver passbolt pgbackweb pydio-cells sequin soketi-app-manager
    vvveb vvveb-with-mariadb vvveb-with-mysql web-check
  embystat
  `),
};

/** Published ports that are deliberately not part of `exposure` (they are not renumbered at install). */
const FIXED_PORTS = ["adguard:adguardhome:53/tcp", "adguard:adguardhome:53/udp"];

interface Service { environment?: unknown; command?: unknown; entrypoint?: unknown }
const services = (tpl: TemplateDef): Record<string, Service> => (parse(tpl.composeFile, { merge: true }) as { services: Record<string, Service> }).services;
const openSlugs = Object.keys(TEMPLATES).filter((slug) => composeOpenPorts(TEMPLATES[slug].composeFile).length > 0);

/** The generated secret keys that reach a publishing service (its environment, command, or a config file of its own). */
function receivedSecrets(tpl: TemplateDef): string[] {
  const publishing = new Set(composeOpenPorts(tpl.composeFile).map((p) => p.service));
  const all = services(tpl);
  const text = [...publishing].map((s) => JSON.stringify([all[s].environment, all[s].command, all[s].entrypoint])).join("\n");
  const mounts = (tpl.mounts ?? []).filter((m) => publishing.has(m.serviceName)).map((m) => m.content).join("\n");
  const keys = (tpl.secrets ?? []).map((s) => (typeof s === "string" ? s : s.key));
  return keys.filter((k) => new RegExp(`\\$\\{?${k}(?![A-Za-z0-9_])`).test(text) || mounts.includes(k));
}

describe("templates that publish a port have a sign-in", () => {
  const listed = Object.values(LISTED).flat();
  const known = [...Object.keys(GENERATED_SIGN_IN), ...Object.keys(REQUIRED_FROM_USER), ...listed];

  it("every publishing template is classified, and only once", () => {
    expect(openSlugs.filter((s) => !known.includes(s))).toEqual([]);
    expect(known.filter((s, i) => known.indexOf(s) !== i)).toEqual([]);
  });

  it("no entry outlives its template or its published port", () => {
    expect(known.filter((s) => !openSlugs.includes(s))).toEqual([]);
  });

  it("a generated sign-in really reaches the service that publishes the port", () => {
    const missing = Object.entries(GENERATED_SIGN_IN)
      .filter(([slug, key]) => TEMPLATES[slug] && !receivedSecrets(TEMPLATES[slug]).includes(key))
      .map(([slug, key]) => `${slug}:${key}`);
    expect(missing).toEqual([]);
    for (const [slug, key] of Object.entries(REQUIRED_FROM_USER)) expect(TEMPLATES[slug].composeFile).toContain(`\${${key}:?`);
  });

  it("publishes nothing on every address that `exposure` does not declare", () => {
    const stray: string[] = [];
    for (const [slug, tpl] of Object.entries(TEMPLATES)) {
      const declared = new Set((toManifest(tpl).exposure ?? []).map((e) => `${e.serviceName}:${e.containerPort}`));
      for (const p of composeOpenPorts(tpl.composeFile)) {
        const id = `${slug}:${p.service}:${p.target}`;
        if (!declared.has(`${p.service}:${p.target}`) && !FIXED_PORTS.includes(id)) stray.push(id);
      }
    }
    expect(stray).toEqual([]);
  });
});

const LOCAL_SLUGS = words(`
  alertmanager apprise-api calibre-web calibre-web-automated-book-downloader changedetection chroma dashy dozzle fileflows firefox
  flipt glances glpi handbrake jaeger kuzzle loki mage-ai mealie metube nocobase ollama prefect prometheus redis-insight spacebot supertokens-with-mysql
  supertokens-with-postgresql syncthing windmill
`);

const install = (slug: string) => {
  const manifest = toManifest(TEMPLATES[slug]);
  const exposures = manifest.exposure ?? [];
  const r = rewriteHostPorts(manifest.composeFile, exposures, exposures.map((_, i) => 34000 + i), manifest.mounts);
  return { manifest, ...r };
};

describe("templates kept on the server's loopback address", () => {
  it.each(LOCAL_SLUGS)("%s publishes on loopback only, gets no domain and keeps a free port of its own", (slug) => {
    const { compose, portMappings } = install(slug);
    expect(composeOpenPorts(compose)).toEqual([]);
    expect(inferComposeWeb(compose)).toBeNull();
    expect(portMappings.length).toBeGreaterThan(0);
    portMappings.forEach((m, i) => {
      expect(m.hostPort).toBe(34000 + i);
      expect(m.mode).toBe("domain"); // never listed as a link on the public address
      expect(compose).toContain(`host_ip: "127.0.0.1"\n        published: "${m.hostPort}"\n        target: ${m.containerPort}\n`);
    });
    // a server address never replaces `localhost` for a loopback port
    expect(substituteSelfUrls(compose, portMappings, { domain: null, https: false, serverIp: "203.0.113.7", web: null }).compose).toBe(compose);
  });

  it("an MQTT broker keeps its dashboard published and its client port local", () => {
    const { compose } = install("emqx");
    expect(composeOpenPorts(compose).map((p) => p.target)).toEqual(["18083"]);
  });
});

describe("templates with a web UI ask for a sign-in", () => {
  const env = (slug: string) => resolveVariables(toManifest(TEMPLATES[slug]), { appName: slug });
  const compose = (slug: string) => TEMPLATES[slug].composeFile;

  it("generates a distinct value for every new credential", () => {
    const expected: Record<string, string[]> = {
      "node-red": ["NODE_RED_ADMIN_PASSWORD"],
      firefox: ["PASSWORD_FIREFOX"],
      libreoffice: ["PASSWORD_LIBREOFFICE"],
      foundryvtt: ["FOUNDRY_ADMIN"],
      "supertokens-with-mysql": ["API_KEYS"],
      "supertokens-with-postgresql": ["API_KEYS"],
      "unleash-with-postgresql": ["UNLEASH_FRONTEND_TOKEN", "UNLEASH_CLIENT_TOKEN"],
      "unleash-without-database": ["UNLEASH_FRONTEND_TOKEN", "UNLEASH_CLIENT_TOKEN"],
      victoriametrics: ["VM_PASSWORD"],
      localai: ["LOCALAI_API_KEY"],
      pinchflat: ["PINCHFLAT_PASSWORD"],
      owncast: ["OWNCAST_ADMIN_PASSWORD", "OWNCAST_STREAM_KEY"],
    };
    for (const [slug, keys] of Object.entries(expected)) {
      for (const k of keys) {
        expect(env(slug)[k]).toMatch(/^[A-Za-z0-9]{24,}$/);
        expect(env(slug)[k]).not.toBe(env(slug)[k]);
      }
    }
  });

  it("browser desktops switch their own sign-in on", () => {
    for (const slug of ["firefox", "handbrake"]) {
      expect(compose(slug)).toMatch(/WEB_AUTHENTICATION(=|: ")1/);
      expect(compose(slug)).toContain("WEB_AUTHENTICATION_ALLOW_INSECURE");
    }
    expect(compose("firefox")).toContain("http://127.0.0.1:5800/favicon.ico");
    expect(compose("libreoffice")).toContain("PASSWORD=${PASSWORD_LIBREOFFICE}");
  });

  it("the flow editor's settings file asks for the generated password and carries no placeholder", () => {
    const [mount] = TEMPLATES["node-red"].mounts ?? [];
    expect(mount.target).toBe("/data/settings.js");
    expect(mount.content).toContain("adminAuth");
    expect(mount.content).not.toContain("${");
  });

  it("the camera recorder publishes only its sign-in port, over plain HTTP behind the proxy", () => {
    expect(composeOpenPorts(compose("frigate")).map((p) => p.target)).toEqual(["8971"]);
    expect(TEMPLATES.frigate.mounts?.[0].content).toContain("tls:\n  enabled: False");
  });

  it("keeps the values of these templates per install", () => {
    for (const slug of ["unleash-with-postgresql", "unleash-without-database"]) expect(compose(slug)).not.toContain("unleash-insecure");
    expect(compose("foundryvtt")).not.toContain("atropos");
    expect(compose("mealie")).toMatch(/ALLOW_SIGNUP: "false"/);
    for (const slug of ["nexus", "nexus-arm"]) expect(compose(slug)).not.toMatch(/RANDOMPASSWORD(=|:-)false/);
    expect(compose("mosquitto")).not.toMatch(/\$ALLOW_ANONYMOUS|ALLOW_ANONYMOUS:-true/);
    expect(compose("cube")).toContain('CUBEJS_DEV_MODE: "false"');
    expect(compose("cube")).toContain("${CUBEJS_DB_PORT:-5432}"); // a blank port field falls back
  });
});

describe("templates start with the image they name", () => {
  it("the MQTT broker writes its password file from scratch at every start", () => {
    const start = TEMPLATES.mosquitto.composeFile;
    expect(start).toContain("rm -f /mosquitto/config/passwords && mosquitto_passwd -b -c /mosquitto/config/passwords ");
    expect(start).not.toContain("touch /mosquitto/config/passwords"); // `-c` refuses a file that is already there
    expect(start).toMatch(/mosquitto_passwd [^;]+ && chmod 0700 \/mosquitto\/config\/passwords && chown mosquitto:mosquitto \/mosquitto\/config\/passwords; fi && exec mosquitto /);
  });

  it("the feature flag server is started by its image and gets both values of its first account", () => {
    for (const slug of ["unleash-with-postgresql", "unleash-without-database"]) {
      const file = TEMPLATES[slug].composeFile;
      expect(file).not.toMatch(/^ +command:/m);
      expect(file).toContain("- UNLEASH_DEFAULT_ADMIN_USERNAME=admin\n      - 'UNLEASH_DEFAULT_ADMIN_PASSWORD=${PASSWORD_UNLEASH}'\n");
    }
  });
});

describe("the importer's access rules", () => {
  const bundled = (generated as unknown as { templates: Record<string, AccessTemplate> }).templates;

  it("are all reflected in the generated catalog", () => {
    for (const [slug, rule] of Object.entries(ACCESS_RULES)) {
      const t = bundled[slug];
      for (const [, replace] of rule.edits ?? []) expect(t.composeFile).toContain(replace);
      for (const s of rule.secrets ?? []) expect(t.secrets).toContainEqual(s);
      if (rule.describe) expect(t.description).toContain(rule.describe[1]);
      if (rule.local) {
        expect(t.description.endsWith(LOCAL_NOTE)).toBe(true);
        expect((t.exposure ?? []).every((e) => e.loopback === true && !e.public)).toBe(true);
      }
    }
  });

  it("turn a freshly imported entry into the local form", () => {
    const chroma: AccessTemplate = {
      description: "A store",
      composeFile: 'services:\n  chromadb:\n    ports:\n      - "20026:8000"\n    image: x\n',
      exposure: [{ serviceName: "chromadb", containerPort: 8000, defaultMode: "domain", public: true }],
    };
    applyAccessRules({ chroma }, { chroma: ACCESS_RULES.chroma });
    expect(chroma.composeFile).toBe('services:\n  chromadb:\n    ports:\n      - host_ip: "127.0.0.1"\n        published: "20026"\n        target: 8000\n    image: x\n');
    expect(chroma.exposure).toEqual([{ serviceName: "chromadb", containerPort: 8000, defaultMode: "hostPort", public: false, loopback: true }]);
    expect(chroma.description).toBe(`A store. ${LOCAL_NOTE}`);
  });

  it("stop the import when a template no longer fits its rule", () => {
    expect(() => applyAccessRules(structuredClone(bundled))).toThrow(/access rule for/);
  });
});
