import { describe, it, expect } from "vitest";
import { appSourceSummary, isDockerfileApp } from "./apps";
import { visibleConfigGroups, type ConfigGatingFacts } from "./config-groups";

const facts: ConfigGatingFacts = { source: "GIT", gitUrl: null, hasInlineDockerfile: true, isPreview: false, canWrite: true, clusterId: null, webhookToken: null, domain: "a.example.com", domainKind: "custom", volumes: [], hasConfigMounts: false, composePath: null };
const cards = (a: ConfigGatingFacts) => visibleConfigGroups(a).flatMap((g) => g.cardIds);

describe("a Dockerfile app (no repository)", () => {
  it("is told apart from a Git app with an inline Dockerfile", () => {
    expect(isDockerfileApp(facts)).toBe(true);
    expect(isDockerfileApp({ ...facts, gitUrl: "https://github.com/o/r.git" })).toBe(false);
    expect(appSourceSummary({ source: "GIT", gitUrl: null, hasInlineDockerfile: true, image: null, gitBranch: null })).toBe("dockerfile");
  });

  it("shows the build cards and no repository card", () => {
    const shown = cards(facts);
    expect(shown).toContain("build");
    expect(shown).toContain("credentials"); // the registry login of a private base image
    for (const id of ["source", "watchPaths", "preview", "webhooks"] as const) expect(shown).not.toContain(id);
    expect(cards({ ...facts, gitUrl: "https://github.com/o/r.git" })).toEqual(expect.arrayContaining(["source", "credentials", "watchPaths", "preview"]));
  });
});
