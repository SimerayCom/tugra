// How generated templates ask for a sign-in. The importer runs `applyAccessRules` over its own output, so these
// choices survive a re-import. A rule either gives the app a generated credential (`edits` + `secrets`) or keeps its
// published port on the server itself (`local`). No runtime imports: the file stays runnable on its own.
import type { SecretKind } from "./catalog";

export interface AccessTemplate {
  description: string;
  composeFile: string;
  secrets?: { key: string; kind?: SecretKind; len?: number }[];
  exposure?: { serviceName: string; containerPort: number; defaultMode: "domain" | "hostPort"; public?: boolean; loopback?: boolean }[];
}

export interface AccessRule {
  /** Publish the template's ports on the server's loopback address only (no domain at install). */
  local?: boolean;
  /** `[find, replace]` pairs on the compose text; each `find` must occur exactly once. */
  edits?: [string, string][];
  secrets?: { key: string; kind: SecretKind; len: number }[];
  /** `[find, replace]` on the description. */
  describe?: [string, string];
}

export const LOCAL_NOTE = "Reachable only from the server until you publish it.";

/** One published port in compose long syntax, bound to loopback. */
export function loopbackPortLines(indent: string, hostPort: number | string, containerPort: number | string): string[] {
  return [`${indent}- host_ip: "127.0.0.1"`, `${indent}  published: "${hostPort}"`, `${indent}  target: ${containerPort}`];
}

const local: AccessRule = { local: true };

const keepLocalWithFirstAccount = (find: string): AccessRule => ({
  local: true,
  describe: [find, `${find} Change the initial password before you publish it.`],
});

const jlesageSignIn = (key: string): string =>
  [
    "      - WEB_AUTHENTICATION=1",
    // TLS ends at the proxy, which talks plain HTTP to the container; the sign-in cookie needs an https domain (or localhost)
    "      - WEB_AUTHENTICATION_ALLOW_INSECURE=1",
    "      - WEB_AUTHENTICATION_USERNAME=admin",
    `      - 'WEB_AUTHENTICATION_PASSWORD=\${${key}}'`,
    "",
  ].join("\n");

const supertokens: AccessRule = {
  local: true,
  edits: [["'API_KEYS=${API_KEYS:-}'", "'API_KEYS=${API_KEYS}'"]],
  secrets: [{ key: "API_KEYS", kind: "alnum", len: 32 }],
};

const unleash: AccessRule = {
  edits: [
    // the first account is made from the two values together
    [
      "      - 'UNLEASH_DEFAULT_ADMIN_PASSWORD=${PASSWORD_UNLEASH}'\n",
      "      - UNLEASH_DEFAULT_ADMIN_USERNAME=admin\n      - 'UNLEASH_DEFAULT_ADMIN_PASSWORD=${PASSWORD_UNLEASH}'\n",
    ],
    [
      "'INIT_FRONTEND_API_TOKENS=default:default:development.unleash-insecure-frontend-api-token'",
      "'INIT_FRONTEND_API_TOKENS=default:development.${UNLEASH_FRONTEND_TOKEN}'",
    ],
    ["'INIT_CLIENT_API_TOKENS=default:development.unleash-insecure-api-token'", "'INIT_CLIENT_API_TOKENS=default:development.${UNLEASH_CLIENT_TOKEN}'"],
  ],
  secrets: [
    { key: "UNLEASH_FRONTEND_TOKEN", kind: "hex", len: 48 },
    { key: "UNLEASH_CLIENT_TOKEN", kind: "hex", len: 48 },
  ],
  describe: ["for enterprises.", "for enterprises. Sign in as admin with the generated password."],
};

/** Both Nexus images set this option, each in its own way. */
const nexus = (find: string, replace: string): AccessRule => ({
  edits: [[find, replace]],
  describe: ["default credentials: admin/admin123", "sign in as admin with the password in /nexus-data/admin.password"],
});

export const ACCESS_RULES: Record<string, AccessRule> = {
  "apprise-api": local,
  "calibre-web-automated-book-downloader": local,
  changedetection: local,
  chroma: local,
  dashy: local,
  dozzle: local,
  fileflows: local,
  flipt: local,
  glances: local,
  kuzzle: local,
  "mage-ai": local,
  metube: local,
  prefect: local,
  "redis-insight": local,
  spacebot: local,
  syncthing: local,
  "supertokens-with-mysql": supertokens,
  "supertokens-with-postgresql": supertokens,
  "unleash-with-postgresql": unleash,
  // the image starts itself; the file the imported command names is not in it any more
  "unleash-without-database": { ...unleash, edits: [...(unleash.edits ?? []), ["    command:\n      - node\n      - index.js\n", ""]] },
  nexus: nexus("${NEXUS_SECURITY_RANDOMPASSWORD:-false}", "${NEXUS_SECURITY_RANDOMPASSWORD:-true}"),
  "nexus-arm": nexus("- NEXUS_SECURITY_RANDOMPASSWORD=false", "- NEXUS_SECURITY_RANDOMPASSWORD=true"),
  "calibre-web": keepLocalWithFirstAccount("downloading eBooks."),
  glpi: keepLocalWithFirstAccount("service desk operations."),
  nocobase: keepLocalWithFirstAccount("no-code/low-code platform."),
  windmill: keepLocalWithFirstAccount("internal apps."),
  firefox: {
    local: true,
    edits: [
      ["      - FQDN_FIREFOX_5800=", `${jlesageSignIn("PASSWORD_FIREFOX")}      - FQDN_FIREFOX_5800=`],
      // the page itself redirects to the sign-in, the icon does not
      ["        - 'http://127.0.0.1:5800/'\n", "        - 'http://127.0.0.1:5800/favicon.ico'\n"],
    ],
    secrets: [{ key: "PASSWORD_FIREFOX", kind: "alnum", len: 32 }],
    describe: ["without limits.", "without limits. Sign in as admin with the generated password."],
  },
  libreoffice: {
    edits: [
      ["      - FQDN_LIBREOFFICE_3000=", "      - CUSTOM_USER=admin\n      - 'PASSWORD=${PASSWORD_LIBREOFFICE}'\n      - FQDN_LIBREOFFICE_3000="],
      // the sign-in answers 401 to the health check, which is still a running server
      ["        - wget\n        - '-q'\n        - '--spider'\n", "        - curl\n        - '-s'\n        - '-o'\n        - /dev/null\n"],
    ],
    secrets: [{ key: "PASSWORD_LIBREOFFICE", kind: "alnum", len: 32 }],
    describe: ["office suite.", "office suite. Sign in as admin with the generated password."],
  },
  foundryvtt: {
    edits: [["${FOUNDRY_ADMIN:-atropos}", "${FOUNDRY_ADMIN}"]],
    secrets: [{ key: "FOUNDRY_ADMIN", kind: "alnum", len: 32 }],
  },
  mealie: {
    edits: [["${ALLOW_SIGNUP:-true}", "${ALLOW_SIGNUP:-false}"]],
  },
  mosquitto: {
    edits: [
      ["${ALLOW_ANONYMOUS:-true}", "${ALLOW_ANONYMOUS:-false}"],
      // the start script is filled in by compose from the env file, so it needs the same defaults as `environment`
      ["if [ '$REQUIRE_CERTIFICATE' = 'true' ]", "if [ '${REQUIRE_CERTIFICATE:-false}' = 'true' ]"],
      ["echo 'require_certificate '$REQUIRE_CERTIFICATE ", "echo 'require_certificate '${REQUIRE_CERTIFICATE:-false} "],
      ["echo 'allow_anonymous '$ALLOW_ANONYMOUS ", "echo 'allow_anonymous '${ALLOW_ANONYMOUS:-false} "],
      // `-c` creates the file and newer images refuse one that is already there, so every start writes it afresh
      ["touch /mosquitto/config/passwords && chmod 0700 /mosquitto/config/passwords && chown root:root /mosquitto/config/passwords && mosquitto_passwd", "rm -f /mosquitto/config/passwords && mosquitto_passwd"],
      ["&& chown mosquitto:mosquitto /mosquitto/config/passwords;", "&& chmod 0700 /mosquitto/config/passwords && chown mosquitto:mosquitto /mosquitto/config/passwords;"],
    ],
  },
};

function replaceOnce(slug: string, text: string, find: string, replace: string): string {
  const parts = text.split(find);
  if (parts.length !== 2) throw new Error(`access rule for "${slug}": expected one "${find}", found ${parts.length - 1}`);
  return parts.join(replace);
}

function applyRule(slug: string, t: AccessTemplate, rule: AccessRule): void {
  for (const [find, replace] of rule.edits ?? []) t.composeFile = replaceOnce(slug, t.composeFile, find, replace);
  for (const s of rule.secrets ?? []) t.secrets = [...(t.secrets ?? []), { ...s }];
  if (rule.describe) t.description = replaceOnce(slug, t.description, ...rule.describe);
  if (!rule.local) return;
  for (const e of t.exposure ?? []) {
    const line = new RegExp(`^( +)- "(\\d+):${e.containerPort}"$`, "m");
    const m = line.exec(t.composeFile);
    if (!m) throw new Error(`access rule for "${slug}": no published port ${e.containerPort}`);
    t.composeFile = t.composeFile.replace(line, loopbackPortLines(m[1], m[2], e.containerPort).join("\n"));
    e.defaultMode = "hostPort";
    e.public = false;
    e.loopback = true;
  }
  t.description = `${t.description.replace(/(?<![.!?])$/, ".")} ${LOCAL_NOTE}`;
}

/** Apply every rule in place. A rule that no longer fits its template stops the import instead of being skipped. */
export function applyAccessRules(templates: Record<string, AccessTemplate>, rules: Record<string, AccessRule> = ACCESS_RULES): void {
  for (const [slug, rule] of Object.entries(rules)) {
    const t = templates[slug];
    if (!t) throw new Error(`access rule for "${slug}": template not found`);
    applyRule(slug, t, rule);
  }
}
