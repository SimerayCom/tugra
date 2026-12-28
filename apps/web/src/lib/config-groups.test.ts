import { describe, it, expect } from "vitest";
import {
  backupVolumes,
  CONFIG_CARDS,
  CONFIG_GROUPS,
  CONFIG_GROUP_KEYS,
  DEFAULT_CONFIG_GROUP,
  visibleConfigGroups,
  type ConfigGatingFacts,
} from "./config-groups";

/** A fully-visible GIT app (every group populated), overridable per-test. */
function facts(over: Partial<ConfigGatingFacts> = {}): ConfigGatingFacts {
  return {
    source: "GIT",
    isPreview: false,
    canWrite: true,
    clusterId: null,
    webhookToken: "tok",
    domain: "app.example.com",
    domainKind: "custom",
    volumes: [{ name: "data", path: "/data" }],
    hasConfigMounts: false,
    composePath: null,
    ...over,
  };
}

const keysOf = (f: ConfigGatingFacts) => visibleConfigGroups(f).map((g) => g.key);
const group = (f: ConfigGatingFacts, key: string) => visibleConfigGroups(f).find((g) => g.key === key);

describe("config-groups registry", () => {
  it("every card maps to a known group and each id appears exactly once", () => {
    const ids = CONFIG_CARDS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length); // no dupes
    for (const c of CONFIG_CARDS) {
      expect(CONFIG_GROUP_KEYS).toContain(c.group);
    }
  });

  it("general is always first and present, and is the default group", () => {
    expect(CONFIG_GROUPS[0].key).toBe("general");
    expect(DEFAULT_CONFIG_GROUP).toBe("general");
    // even a locked-down COMPOSE preview app keeps General (EnvironmentCard always renders)
    expect(keysOf(facts({ source: "COMPOSE", isPreview: true, webhookToken: null, domain: null }))[0]).toBe("general");
  });
});

describe("visibleConfigGroups", () => {
  it("shows all 8 groups for a GIT app with a domain and volumes", () => {
    expect(keysOf(facts())).toEqual([
      "general",
      "build",
      "environment",
      "domains",
      "storage",
      "health-resources",
      "automation",
      "danger",
    ]);
  });

  it("every kind of app has the credentials card: each may pull a private image", () => {
    for (const over of [{}, { source: "COMPOSE" }, { source: "COMPOSE", composePath: "c.yml" }, { source: "GIT", gitUrl: "https://x/y.git" }, { source: "GIT", gitUrl: null, hasInlineDockerfile: true }]) {
      expect(group(facts(over as never), "build")!.cardIds).toContain("credentials");
    }
  });

  it("emits groups in CONFIG_GROUPS order", () => {
    const order = CONFIG_GROUPS.map((g) => g.key);
    const got = keysOf(facts());
    expect(got).toEqual(order.filter((k) => got.includes(k)));
  });

  it("COMPOSE (writable, not preview) shows general, build, environment, domains (via expose) and danger", () => {
    const f = facts({ source: "COMPOSE", webhookToken: null, domain: null, domainKind: null, volumes: [] });
    // (a single-server compose app gets the deploy-hooks card: the hook runs in a chosen service)
    // storage: the volume backups card (its database dumps are set up there, even with no named volume)
    expect(keysOf(f)).toEqual(["general", "build", "environment", "domains", "storage", "automation", "danger"]);
    expect(group(f, "storage")!.cardIds).toEqual(["volumeBackups"]);
    expect(group(f, "automation")!.cardIds).toEqual(["deployHooks", "deployGate"]);
    // general holds the description note (metadata, every app type) + the always-on cards (environment + tags)
    expect(group(f, "general")!.cardIds).toEqual(["description", "environment", "move", "tags"]);
    expect(group(f, "build")!.cardIds).toEqual(["containerLabels", "credentials"]); // labels: read-only applied view + a note
    expect(group(f, "environment")!.cardIds).toEqual(["env", "databaseLinks", "secretRefs"]); // secret refs resolve on compose deploys too; a managed compose app links managed databases
    expect(group(f, "domains")!.cardIds).toEqual(["expose", "serviceDomains"]); // compose gains per-service domains
  });

  it("a locked-down COMPOSE preview app collapses to general, build, environment (+ danger for a writer)", () => {
    const f = facts({ source: "COMPOSE", isPreview: true, webhookToken: null, domain: null, domainKind: null, volumes: [] });
    expect(keysOf(f)).toEqual(["general", "build", "environment", "danger"]);
    // preview hides tags, so general is just environment
    expect(group(f, "general")!.cardIds).toEqual(["environment"]);
  });

  it("COMPOSE with a webhook token surfaces automation with the hooks card and webhooks", () => {
    const f = facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] });
    expect(keysOf(f)).toContain("automation");
    expect(group(f, "automation")!.cardIds).toEqual(["deployHooks", "webhooks", "deployGate"]);
  });

  it("the deploy gate is offered for every kind of app one may configure, and not for a preview", () => {
    for (const over of [{}, { source: "IMAGE" }, { source: "COMPOSE" }, { clusterId: "c1" }]) expect(group(facts(over), "automation")!.cardIds).toContain("deployGate");
    for (const over of [{ isPreview: true }, { canWrite: false }]) expect(group(facts(over), "automation")?.cardIds ?? []).not.toContain("deployGate");
  });

  it("description note shows in general for every app type, hidden on a preview", () => {
    expect(group(facts(), "general")!.cardIds[0]).toBe("description"); // first in general
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "general")!.cardIds).toContain("description");
    expect(group(facts({ isPreview: true }), "general")!.cardIds).not.toContain("description");
  });

  it("isPreview hides tags, preview and expose", () => {
    const f = facts({ isPreview: true });
    expect(group(f, "general")!.cardIds).not.toContain("tags");
    expect(group(f, "automation")!.cardIds).not.toContain("preview");
    expect(group(f, "domains")?.cardIds ?? []).not.toContain("expose");
  });

  it("containerLabels follows dockerOptions in build, for every app type, writers only", () => {
    const ids = group(facts(), "build")!.cardIds;
    expect(ids.indexOf("containerLabels")).toBe(ids.indexOf("dockerOptions") + 1);
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "build")!.cardIds).toContain("containerLabels");
    expect(group(facts({ isPreview: true }), "build")!.cardIds).toContain("containerLabels"); // shows the preview note
    expect(group(facts({ canWrite: false }), "build")?.cardIds ?? []).not.toContain("containerLabels");
  });

  it("domainOptions appears only when a domain is set", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("domainOptions");
    expect(group(facts({ domain: null }), "domains")?.cardIds ?? []).not.toContain("domainOptions");
  });

  it("extraPorts is hidden on a swarm app (a swarm service never publishes them) unless ports are stored, so they can be cleared", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("extraPorts");
    expect(group(facts({ clusterId: "c1" }), "domains")?.cardIds ?? []).not.toContain("extraPorts");
    expect(group(facts({ clusterId: "c1", extraPorts: [{ hostPort: 9000 }] }), "domains")!.cardIds).toContain("extraPorts");
  });

  it("an app whose domain was removed with TUGRA_PROXY_CIDR still on keeps the section, so the setting can be turned off", () => {
    expect(group(facts({ domain: null, proxyCidrEnv: true }), "domains")!.cardIds).toContain("domainOptions");
  });

  it("customCert needs a domain, write access and a non-preview app", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("customCert");
    expect(group(facts({ domain: null }), "domains")?.cardIds ?? []).not.toContain("customCert");
    expect(group(facts({ isPreview: true }), "domains")?.cardIds ?? []).not.toContain("customCert");
    expect(group(facts({ canWrite: false }), "domains")?.cardIds ?? []).not.toContain("customCert");
  });

  it("volumeBackups offers every named volume a compose app owns as a choice (off until chosen), never an external one", () => {
    const compose = facts({ source: "COMPOSE", volumes: [], composeVolumes: [
      { key: "pgdata", backedUp: true, backupable: true, mounts: [{ service: "db", path: "/var/lib/postgresql/data" }] },
      { key: "uploads", backedUp: false, backupable: true, mounts: [{ service: "web", path: "/app/uploads" }] },
      { key: "shared", backedUp: false, backupable: false, mounts: [{ service: "web", path: "/shared" }] },
    ] });
    expect(group(compose, "storage")!.cardIds).toContain("volumeBackups");
    expect(backupVolumes(compose)).toEqual([
      { name: "pgdata", path: "/var/lib/postgresql/data", optional: true, chosen: true },
      { name: "uploads", path: "/app/uploads", optional: true, chosen: false },
    ]);
    // an existing compose app with nothing chosen: every volume is offered, none is backed up
    const untouched = facts({ source: "COMPOSE", volumes: [], composeVolumes: [{ key: "pgdata", backedUp: false, backupable: true, mounts: [{ service: "db", path: "/d" }] }] });
    expect(backupVolumes(untouched).map((v) => v.chosen)).toEqual([false]);
    // a compose app always has the card: its database dumps are set up there, even with no named volume of its own
    expect(group(facts({ source: "COMPOSE", volumes: [], composeVolumes: [{ key: "shared", backedUp: false, backupable: false, mounts: [] }] }), "storage")!.cardIds).toContain("volumeBackups");
    expect(backupVolumes(facts())).toEqual([{ name: "data", path: "/data" }]);
  });

  it("volumeBackups appears only when there is at least one volume", () => {
    expect(group(facts(), "storage")!.cardIds).toContain("volumeBackups");
    expect(group(facts({ volumes: [] }), "storage")!.cardIds).not.toContain("volumeBackups");
  });

  it("buildArgs is GIT-only", () => {
    expect(group(facts(), "build")!.cardIds).toContain("buildArgs");
    expect(group(facts({ source: "DOCKERFILE" }), "build")?.cardIds ?? []).not.toContain("buildArgs");
    expect(group(facts(), "build")!.cardIds).toContain("buildSecrets");
    expect(group(facts({ source: "IMAGE" }), "build")?.cardIds ?? []).not.toContain("buildSecrets");
  });

  it("source card edits non-compose apps and needs write + non-preview", () => {
    expect(group(facts(), "build")!.cardIds).toContain("source"); // GIT
    expect(group(facts({ source: "IMAGE" }), "build")!.cardIds).toContain("source");
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "build")?.cardIds ?? []).not.toContain("source"); // pasted compose
    expect(group(facts({ isPreview: true }), "build")?.cardIds ?? []).not.toContain("source");
    expect(group(facts({ canWrite: false }), "build")?.cardIds ?? []).not.toContain("source");
  });

  it("extraPorts card is non-compose only (+ write, non-preview)", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("extraPorts"); // GIT
    expect(group(facts({ source: "IMAGE" }), "domains")!.cardIds).toContain("extraPorts");
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "domains")?.cardIds ?? []).not.toContain("extraPorts");
    expect(group(facts({ isPreview: true }), "domains")?.cardIds ?? []).not.toContain("extraPorts");
    expect(group(facts({ canWrite: false }), "domains")?.cardIds ?? []).not.toContain("extraPorts");
  });

  it("networkAliases card is non-compose only (+ write, non-preview)", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("networkAliases"); // GIT
    expect(group(facts({ source: "IMAGE" }), "domains")!.cardIds).toContain("networkAliases");
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "domains")?.cardIds ?? []).not.toContain("networkAliases");
    expect(group(facts({ isPreview: true }), "domains")?.cardIds ?? []).not.toContain("networkAliases");
    expect(group(facts({ canWrite: false }), "domains")?.cardIds ?? []).not.toContain("networkAliases");
    expect(group(facts({ clusterId: "c1" }), "domains")!.cardIds).not.toContain("networkAliases"); // swarm can't emit --network-alias
  });

  it("networking card is non-compose, writer-only, non-preview and non-swarm", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("networking"); // GIT
    expect(group(facts({ source: "IMAGE" }), "domains")!.cardIds).toContain("networking");
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "domains")?.cardIds ?? []).not.toContain("networking");
    expect(group(facts({ isPreview: true }), "domains")?.cardIds ?? []).not.toContain("networking");
    expect(group(facts({ canWrite: false }), "domains")?.cardIds ?? []).not.toContain("networking");
    expect(group(facts({ clusterId: "c1" }), "domains")!.cardIds).not.toContain("networking");
    const ids = group(facts(), "domains")!.cardIds;
    expect(ids.indexOf("networking")).toBeLessThan(ids.indexOf("networkAliases")); // sits directly above the aliases card
  });

  it("containerPort card is non-compose only (+ write, non-preview)", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("containerPort"); // GIT
    expect(group(facts({ source: "IMAGE" }), "domains")!.cardIds).toContain("containerPort");
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "domains")?.cardIds ?? []).not.toContain("containerPort");
    expect(group(facts({ isPreview: true }), "domains")?.cardIds ?? []).not.toContain("containerPort");
    expect(group(facts({ canWrite: false }), "domains")?.cardIds ?? []).not.toContain("containerPort");
  });

  it("basicAuth card needs a domain, write access and a non-preview app", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("basicAuth");
    expect(group(facts({ domain: null }), "domains")?.cardIds ?? []).not.toContain("basicAuth");
    expect(group(facts({ isPreview: true }), "domains")?.cardIds ?? []).not.toContain("basicAuth");
    expect(group(facts({ canWrite: false }), "domains")?.cardIds ?? []).not.toContain("basicAuth");
  });

  it("redirects card needs a domain, write access and a non-preview app", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("redirects");
    expect(group(facts({ domain: null }), "domains")?.cardIds ?? []).not.toContain("redirects");
    expect(group(facts({ isPreview: true }), "domains")?.cardIds ?? []).not.toContain("redirects");
    expect(group(facts({ canWrite: false }), "domains")?.cardIds ?? []).not.toContain("redirects");
  });

  it("restartPolicy card is classic docker-run only (not compose/cluster/preview), writer", () => {
    expect(group(facts(), "build")!.cardIds).toContain("restartPolicy");
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "build")?.cardIds ?? []).not.toContain("restartPolicy");
    expect(group(facts({ clusterId: "c1" }), "build")?.cardIds ?? []).not.toContain("restartPolicy");
    expect(group(facts({ isPreview: true }), "build")?.cardIds ?? []).not.toContain("restartPolicy");
    expect(group(facts({ canWrite: false }), "build")?.cardIds ?? []).not.toContain("restartPolicy");
  });

  it("watchPaths card shows for a GIT or git-compose app (write, non-preview), not IMAGE/pasted-compose", () => {
    expect(group(facts(), "automation")!.cardIds).toContain("watchPaths"); // GIT
    expect(group(facts({ source: "COMPOSE", composePath: "docker-compose.yml", domain: null, domainKind: null, volumes: [] }), "automation")!.cardIds).toContain("watchPaths"); // git-compose
    expect(group(facts({ source: "IMAGE" }), "automation")?.cardIds ?? []).not.toContain("watchPaths");
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "automation")?.cardIds ?? []).not.toContain("watchPaths"); // pasted compose
    expect(group(facts({ isPreview: true }), "automation")?.cardIds ?? []).not.toContain("watchPaths");
    expect(group(facts({ canWrite: false }), "automation")?.cardIds ?? []).not.toContain("watchPaths");
  });

  it("source card ALSO edits a git-compose app (composePath set) — repo/branch/path", () => {
    const gc = { source: "COMPOSE", composePath: "docker-compose.yml", domain: null, domainKind: null, volumes: [] } as const;
    expect(group(facts(gc), "build")!.cardIds).toContain("source");
    expect(group(facts({ ...gc, isPreview: true }), "build")?.cardIds ?? []).not.toContain("source");
    expect(group(facts({ ...gc, canWrite: false }), "build")?.cardIds ?? []).not.toContain("source");
  });

  it("build card is GIT-only and needs write + non-preview", () => {
    expect(group(facts(), "build")!.cardIds).toContain("build");
    expect(group(facts({ source: "IMAGE" }), "build")?.cardIds ?? []).not.toContain("build");
    expect(group(facts({ isPreview: true }), "build")?.cardIds ?? []).not.toContain("build");
    expect(group(facts({ canWrite: false }), "build")?.cardIds ?? []).not.toContain("build");
  });

  it("extraDomains needs a primary domain, write access, non-preview and a non-clustered app", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("extraDomains");
    expect(group(facts({ domain: null }), "domains")?.cardIds ?? []).not.toContain("extraDomains");
    expect(group(facts({ isPreview: true }), "domains")?.cardIds ?? []).not.toContain("extraDomains");
    expect(group(facts({ canWrite: false }), "domains")?.cardIds ?? []).not.toContain("extraDomains");
    expect(group(facts({ clusterId: "c1" }), "domains")!.cardIds).not.toContain("extraDomains");
    // not exposed, but it kept some: they can still be taken off
    expect(group(facts({ domain: null, extraDomains: ["a.example.com"] }), "domains")!.cardIds).toContain("extraDomains");
    expect(group(facts({ domain: null, clusterId: "c1", extraDomains: ["a.example.com"] }), "domains")!.cardIds).toContain("extraDomains");
    expect(group(facts({ domain: null, extraDomains: [] }), "domains")?.cardIds ?? []).not.toContain("extraDomains");
  });

  it("serviceDomains is COMPOSE-only (+ write, non-preview, non-clustered)", () => {
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "domains")!.cardIds).toContain("serviceDomains");
    expect(group(facts(), "domains")?.cardIds ?? []).not.toContain("serviceDomains"); // GIT app
    expect(group(facts({ source: "COMPOSE", isPreview: true, domain: null, domainKind: null, volumes: [] }), "domains")?.cardIds ?? []).not.toContain("serviceDomains");
    expect(group(facts({ source: "COMPOSE", clusterId: "c1", domain: null, domainKind: null, volumes: [] }), "domains")?.cardIds ?? []).not.toContain("serviceDomains");
  });

  it("domain card needs a custom domainKind", () => {
    expect(group(facts(), "domains")!.cardIds).toContain("domain");
    expect(group(facts({ domainKind: "auto" }), "domains")!.cardIds).not.toContain("domain");
  });

  it("databaseLinks shows for a classic app and for a compose app Tugra manages; it hides for an adopted stack / swarm / preview", () => {
    expect(group(facts(), "environment")!.cardIds).toEqual(["env", "databaseLinks", "secretRefs"]);
    expect(group(facts({ source: "COMPOSE" }), "environment")!.cardIds).toEqual(["env", "databaseLinks", "secretRefs"]);
    expect(group(facts({ source: "COMPOSE", composeAdopt: { project: "p" } }), "environment")!.cardIds).toEqual(["env", "secretRefs"]);
    expect(group(facts({ clusterId: "c1" }), "environment")!.cardIds).toEqual(["env", "secretRefs"]);
    expect(group(facts({ isPreview: true }), "environment")!.cardIds).toEqual(["env"]);
  });

  it("secretRefs shows for classic, compose and swarm apps and hides only for previews", () => {
    expect(group(facts(), "environment")!.cardIds).toContain("secretRefs");
    expect(group(facts({ source: "COMPOSE" }), "environment")!.cardIds).toContain("secretRefs");
    expect(group(facts({ clusterId: "c1" }), "environment")!.cardIds).toContain("secretRefs");
    expect(group(facts({ isPreview: true }), "environment")!.cardIds).not.toContain("secretRefs");
  });

  it("deployHooks shows for a classic app and hides for compose / swarm / preview", () => {
    expect(group(facts(), "automation")!.cardIds).toContain("deployHooks");
    // a single-server compose app gets the hooks card too (the hook runs in a chosen service)
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "automation")!.cardIds).toContain("deployHooks");
    expect(group(facts({ source: "COMPOSE", clusterId: "c1", domain: null, domainKind: null, volumes: [] }), "automation")?.cardIds ?? []).not.toContain("deployHooks");
    expect(group(facts({ source: "COMPOSE", isPreview: true, domain: null, domainKind: null, volumes: [] }), "automation")?.cardIds ?? []).not.toContain("deployHooks");
    expect(group(facts({ clusterId: "c1" }), "automation")!.cardIds).not.toContain("deployHooks");
    expect(group(facts({ isPreview: true }), "automation")!.cardIds).not.toContain("deployHooks");
  });

  it("danger zone holds only the delete card, is last, shows for any writable app (incl. preview/compose), hidden read-only", () => {
    // Last group in the registry, so a Coolify migrant finds 'Danger Zone' at the bottom of the sub-nav.
    expect(CONFIG_GROUPS[CONFIG_GROUPS.length - 1].key).toBe("danger");
    expect(group(facts(), "danger")!.cardIds).toEqual(["danger"]);
    // Delete stays available on preview and compose apps (both are still deletable by a writer)…
    expect(group(facts({ isPreview: true }), "danger")!.cardIds).toEqual(["danger"]);
    expect(group(facts({ source: "COMPOSE", domain: null, domainKind: null, volumes: [] }), "danger")!.cardIds).toEqual(["danger"]);
    // …and the whole group disappears for a read-only viewer.
    expect(keysOf(facts({ canWrite: false }))).not.toContain("danger");
  });
});


describe("the move card", () => {
  it("is in General for every writer-visible app (clustered ones see it disabled), but not on a preview app", () => {
    expect(group(facts(), "general")!.cardIds).toContain("move");
    expect(group(facts({ clusterId: "c1" }), "general")!.cardIds).toContain("move");
    expect(group(facts({ source: "COMPOSE", volumes: [] }), "general")!.cardIds).toContain("move");
    expect(group(facts({ isPreview: true }), "general")!.cardIds).not.toContain("move");
  });
});
