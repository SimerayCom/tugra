import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { HOST_TOP_LEVEL_FILES, buildHostFilesManifest } from "../update/host-files";

const REPO_ROOT = join(__dirname, "..", "..", "..", "..");
const WORKFLOW = join(REPO_ROOT, ".github", "workflows", "release.yml");

describe(".github/workflows/release.yml", () => {
  const raw = readFileSync(WORKFLOW, "utf8");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = parseYaml(raw) as any;

  it("is valid YAML", () => {
    expect(doc).toBeTruthy();
    expect(doc.jobs).toBeTruthy();
  });

  it("triggers on a version tag + manual dispatch, and can write packages", () => {
    // `on` is parsed as the literal string key under YAML 1.2 core; assert on the raw text to be robust.
    expect(raw).toMatch(/tags:\s*\["v\*\.\*\.\*"\]/);
    expect(raw).toContain("workflow_dispatch");
    // Least-privilege: packages:write lives on build + merge, not the top level (ci + guard stay read-only).
    expect(doc.permissions?.packages).toBeUndefined();
    expect(doc.jobs["build"].permissions?.packages).toBe("write");
    expect(doc.jobs["merge"].permissions?.packages).toBe("write");
  });

  it("offers a dry_run dispatch input that never publishes", () => {
    expect(doc.on.workflow_dispatch.inputs.dry_run.type).toBe("boolean");
    expect(doc.on.workflow_dispatch.inputs.dry_run.default).toBe(false);
    // publish-manifest (and so github-release) is skipped on a dry run; the scratch tag is ci-<run_id>, never latest.
    for (const job of ["publish-manifest", "github-release"]) {
      expect(doc.jobs[job].if).toContain("github.event.inputs.dry_run != 'true'");
    }
    const tagStep = (doc.jobs["meta"].steps as Array<{ id?: string; run?: string }>).find((s) => s.id === "tag")!;
    expect(tagStep.run).toContain('tag="ci-$RUN_ID"; latest=false');
  });

  it("signs a permanent record of the release after versions.json, and publishes it only where the version has none yet", () => {
    const steps = doc.jobs["publish-manifest"].steps as Array<{ name?: string; run?: string }>;
    const sign = steps.find((s) => s.run?.includes("scripts/sign-manifest.mjs"))!.run!;
    expect(sign.indexOf("scripts/sign-release-record.mjs")).toBeGreaterThan(sign.indexOf("scripts/sign-manifest.mjs"));
    expect(sign).toMatch(/sign-release-record\.mjs --version "\$VERSION" --channel "\$CHANNEL" --commit "\$GITHUB_SHA" --versions out\/versions\.json --out-dir out/);
    const publish = steps.find((s) => s.name === "Publish to gh-pages")!.run!;
    // the first record of a version stays: a re-run never overwrites it
    expect(publish).toContain('if [ ! -e "releases/$VERSION" ]; then');
    expect(publish).toMatch(/git add versions\.json versions\.json\.sig host releases \.nojekyll/);
  });

  it("verifies the four attestations with the updater's own check before the manifest is signed", () => {
    const steps = doc.jobs["publish-manifest"].steps as Array<{ run?: string }>;
    const at = steps.findIndex((s) => s.run?.includes("pv_check_release"));
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(steps.findIndex((s) => s.run?.includes("scripts/sign-manifest.mjs")));
    expect(steps[at].run).toMatch(/set -euo pipefail[\s\S]*exit 1/);
  });

  it("that step, executed on the digest files the merge job writes: every image and both agent platforms are asked for; a digest that is missing or malformed stops it", () => {
    const run = (doc.jobs["publish-manifest"].steps as Array<{ run?: string }>).find((s) => s.run?.includes("pv_check_release"))!.run!;
    const hex = (c: string) => c.repeat(64);
    const exec = (over: Record<string, string> = {}, answer = 0) => {
      const dir = mkdtempSync(join(tmpdir(), "release-step-"));
      try {
        mkdirSync(join(dir, "scripts", "lib"), { recursive: true });
        mkdirSync(join(dir, "digests"));
        for (const f of ["hostfiles.sh", "provenance.sh"]) copyFileSync(join(REPO_ROOT, "scripts", "lib", f), join(dir, "scripts", "lib", f));
        // the real library with only its two registry reads replaced; the digest rule of pv_check_image is kept
        writeFileSync(join(dir, "scripts", "lib", "provenance.sh"), `${readFileSync(join(REPO_ROOT, "scripts", "lib", "provenance.sh"), "utf8")}
pv_check_image() { PV_ERROR="refused $1"; _hf_hex_or_fail "$2" && [ -n "$2" ] && echo "image $1 $2 $3" && return ${answer}; }
_pv_check_agent_platforms() { echo "platforms $*"; }
`);
        const files: Record<string, string> = { "hub.digest": `sha256:${hex("a")}\n`, "web.digest": `sha256:${hex("b")}\n`, "updater.digest": `sha256:${hex("c")}\n`, "agent.digest": `sha256:${hex("d")}\n`, "agent-digests.json": JSON.stringify({ amd64: `sha256:${hex("e")}`, arm64: `sha256:${hex("f")}` }), ...over };
        for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, "digests", f), text);
        const r = spawnSync("bash", ["-c", run], { cwd: dir, encoding: "utf8", env: { ...process.env, VERSION: "1.2.3" } });
        return { code: r.status, out: r.stdout.trim().split("\n"), err: r.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(exec()).toMatchObject({
      code: 0,
      out: [`image hub ${hex("a")} 1.2.3`, `image web ${hex("b")} 1.2.3`, `image updater ${hex("c")} 1.2.3`, `image agent ${hex("d")} 1.2.3`, `platforms ${hex("d")} ${hex("e")} ${hex("f")}`, "All four images were built by this workflow"],
    });
    expect(exec({ "updater.digest": "" }).code).not.toBe(0);
    expect(exec({ "agent-digests.json": JSON.stringify({ amd64: `sha256:${hex("e")}` }) }).code).not.toBe(0);
    const refused = exec({}, 1);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("::error::refused hub");
  });

  it("derives the version via the tested script (not inline YAML logic)", () => {
    const steps = doc.jobs["meta"].steps as Array<{ run?: string }>;
    expect(steps.some((s) => s.run?.includes("scripts/release-version.sh"))).toBe(true);
  });

  it("builds all four images from committed deploy/ Dockerfiles with the right ghcr names", () => {
    const include = doc.jobs["build"].strategy.matrix.include as Array<{
      name: string;
      image: string;
      dockerfile: string;
      arch: string;
    }>;
    const byName = Object.fromEntries(include.map((e) => [e.name, e]));
    const expected: Record<string, string> = {
      hub: "ghcr.io/simeraycom/tugra-hub",
      web: "ghcr.io/simeraycom/tugra-web",
      updater: "ghcr.io/simeraycom/tugra-updater",
      agent: "ghcr.io/simeraycom/tugra-agent",
    };
    for (const [name, image] of Object.entries(expected)) {
      const entry = byName[name];
      expect(entry).toBeTruthy();
      expect(entry.image).toBe(image);
      expect(entry.dockerfile.startsWith("deploy/")).toBe(true);
      expect(existsSync(join(REPO_ROOT, entry.dockerfile))).toBe(true);
    }
  });

  it("builds every image natively on amd64 AND arm64 (no QEMU), then merges them into one index", () => {
    const include = doc.jobs["build"].strategy.matrix.include as Array<{
      name: string;
      arch: string;
      platform: string;
      runner: string;
    }>;
    expect([...new Set(include.map((e) => e.name))].sort()).toEqual(["agent", "hub", "updater", "web"]);
    for (const name of ["agent", "hub", "updater", "web"]) {
      const legs = include.filter((e) => e.name === name);
      expect(legs.map((e) => e.platform).sort()).toEqual(["linux/amd64", "linux/arm64"]);
      expect(legs.find((e) => e.arch === "amd64")!.runner).toBe("ubuntu-24.04");
      expect(legs.find((e) => e.arch === "arm64")!.runner).toBe("ubuntu-24.04-arm");
    }
    expect(raw).not.toContain("setup-qemu-action");
    const steps = doc.jobs["build"].steps as Array<{ uses?: string; with?: Record<string, unknown> }>;
    const build = steps.find((s) => s.uses?.startsWith("docker/build-push-action"))!;
    // Pushed by digest only; the tagged manifest list is created by merge.
    expect(String(build.with?.outputs)).toContain("push-by-digest=true");
    expect(String(build.with?.outputs)).toContain("name-canonical=true");
    expect(build.with?.tags).toBeUndefined();
    expect(String(build.with?.["cache-from"])).toContain("type=gha");
    expect(String(build.with?.["cache-to"])).toContain("mode=max");
    const mergeSteps = doc.jobs["merge"].steps as Array<{ run?: string }>;
    const create = mergeSteps.map((s) => s.run ?? "").join("\n");
    expect(create).toContain("imagetools create");
    // the index must keep both arches and one attestation manifest per arch
    expect(create).toContain('["linux/amd64", "linux/arm64"]');
  });

  it("captures the agent's per-arch digests as an artifact for the manifest signer", () => {
    const steps = doc.jobs["merge"].steps as Array<{ run?: string; uses?: string; with?: { name?: string } }>;
    expect(steps.some((s) => s.run?.includes("index.json") && s.run?.includes("agent-digests.json"))).toBe(true);
    expect(steps.some((s) => s.uses?.startsWith("actions/upload-artifact") && s.with?.name === "agent-digests")).toBe(true);
  });

  it("attaches SLSA provenance and an SBOM to every pushed image", () => {
    const steps = doc.jobs["build"].steps as Array<{ uses?: string; with?: Record<string, unknown> }>;
    const build = steps.find((s) => s.uses?.startsWith("docker/build-push-action"))!;
    expect(build).toBeTruthy();
    expect(String(build.with?.provenance)).toMatch(/^(true|mode=(min|max))$/); // never "false"
    expect(build.with?.provenance).not.toBe(false);
    expect(build.with?.sbom).toBe(true);
  });

  it("the agent digest capture still selects by platform and skips the attestation manifests", () => {
    const steps = doc.jobs["merge"].steps as Array<{ run?: string }>;
    const capture = steps.find((s) => s.run?.includes("agent-digests.json"))!.run!;
    expect(capture).toContain('.platform.os=="linux"');
    expect(capture).toContain('.platform.architecture=="amd64"');
    expect(capture).toContain('.platform.architecture=="arm64"');
    // attestation entries (provenance/sbom) must be excluded so they can never be picked as the arch digest.
    expect(capture).toContain("attestation-manifest");
  });

  it("grants the Sigstore signing permissions to merge and attest-host-files, and to no other job", () => {
    // The Sigstore signed provenance (actions/attest-build-provenance) needs id-token:write (keyless OIDC)
    // and attestations:write — granted ONLY on merge (with packages:write) and on attest-host-files (which writes no package). These do
    // NOT move to the top level and are NOT given to ci/guard/build, so unvetted test code never holds them.
    const signing = Object.entries(doc.jobs as Record<string, { permissions?: Record<string, string> }>).filter(([, j]) => j.permissions?.["id-token"] || j.permissions?.attestations);
    expect(signing.map(([n]) => n).sort()).toEqual(["attest-host-files", "merge"]);
    expect(doc.jobs["attest-host-files"].permissions).toEqual({ contents: "read", "id-token": "write", attestations: "write" });
    expect(doc.jobs["merge"].permissions?.["id-token"]).toBe("write");
    expect(doc.jobs["merge"].permissions?.attestations).toBe("write");
    expect(doc.jobs["merge"].permissions?.packages).toBe("write");
    expect(doc.jobs["merge"].permissions?.contents).toBe("read");
    expect(doc.jobs["build"].permissions?.["id-token"]).toBeUndefined();
    expect(doc.jobs["build"].permissions?.attestations).toBeUndefined();
    // No top-level escalation.
    expect(doc.permissions?.["id-token"]).toBeUndefined();
    expect(doc.permissions?.attestations).toBeUndefined();
    expect(doc.permissions?.packages).toBeUndefined();
    // ci + guard never hold the signing/publish tokens.
    for (const job of ["ci", "guard"]) {
      expect(doc.jobs[job].permissions?.["id-token"]).toBeUndefined();
      expect(doc.jobs[job].permissions?.attestations).toBeUndefined();
      expect(doc.jobs[job].permissions?.packages).toBeUndefined();
    }
    expect(doc.jobs["publish-manifest"].permissions?.contents).toBe("write"); // unchanged
  });

  it("adds a Sigstore signed build-provenance attestation step wired to the pushed digest", () => {
    const steps = doc.jobs["merge"].steps as Array<{ id?: string; uses?: string; with?: Record<string, unknown> }>;
    // The merge step exposes the final INDEX digest via `id: index`.
    expect(steps.some((s) => s.id === "index")).toBe(true);
    // A keyless-signed, Rekor-logged provenance attestation, pushed to the registry as an OCI referrer.
    const attest = steps.find((s) => s.uses?.startsWith("actions/attest-build-provenance"))!;
    expect(attest).toBeTruthy();
    expect(attest.uses).toMatch(/@v\d+\.\d+\.\d+$/); // pinned to an exact version, not a floating major
    expect(attest.with?.["push-to-registry"]).toBe(true);
    expect(String(attest.with?.["subject-digest"])).toContain("steps.index.outputs.digest");
    expect(String(attest.with?.["subject-name"])).toContain("matrix.image");
  });

  describe("the attestation of the compose file and scripts", () => {
    type Step = { id?: string; name?: string; run?: string; uses?: string; with?: Record<string, string>; env?: Record<string, string> };
    const attestSteps = () => doc.jobs["attest-host-files"].steps as Step[];
    const publishSteps = () => doc.jobs["publish-manifest"].steps as Step[];
    const dirs: string[] = [];
    const tmp = () => {
      const d = mkdtempSync(join(tmpdir(), "host-att-"));
      dirs.push(d);
      return d;
    };
    afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

    it("scripts/host-files-list.sh prints, byte for byte, the list the release signs", () => {
      const libs = readdirSync(join(REPO_ROOT, "scripts", "lib")).filter((n) => n.endsWith(".sh")).map((n) => `scripts/lib/${n}`);
      const files = Object.fromEntries([...HOST_TOP_LEVEL_FILES, ...libs].map((p) => [p, readFileSync(join(REPO_ROOT, p))]));
      const list = (v: string) => spawnSync("bash", [join(REPO_ROOT, "scripts", "host-files-list.sh"), v], { cwd: tmp(), encoding: "utf8" });
      expect(list("1.2.3-beta.4").stdout).toBe(buildHostFilesManifest("1.2.3-beta.4", files));
      for (const bad of ["", "../x", "1 2"]) expect(list(bad)).toMatchObject({ status: 1, stdout: "" });
    });

    it("the job attests that list under the name the updater asks for, and runs nothing but the checkout and that script", () => {
      const steps = attestSteps();
      expect(steps.filter((s) => s.uses).map((s) => s.uses!.split("@")[0])).toEqual(["actions/checkout", "actions/attest-build-provenance", "actions/upload-artifact"]);
      expect(steps.some((s) => /pnpm|npm |npx|node /.test(s.run ?? ""))).toBe(false);
      const list = steps.find((s) => s.id === "list")!;
      expect(list.run).toContain('bash scripts/host-files-list.sh "$VERSION" > HOSTFILES');
      const attest = steps.find((s) => s.id === "attest")!;
      expect(attest.uses).toMatch(/@v\d+\.\d+\.\d+$/);
      expect(attest.with).toEqual({ "subject-name": "tugra-host-files${{ github.event.inputs.dry_run == 'true' && '-dry-run' || '' }}/${{ needs.meta.outputs.version }}", "subject-digest": "${{ steps.list.outputs.digest }}" });
      expect(readFileSync(join(REPO_ROOT, "scripts", "lib", "provenance.sh"), "utf8")).toContain('PV_HOST_FILES="tugra-host-files"');
    });

    it("the release checks it as the updater does, on the list it signed, before anything is published; a list that is not the attested one stops it", () => {
      const steps = publishSteps();
      const at = steps.findIndex((s) => s.run?.includes("pv_check_host_files"));
      expect(at).toBeGreaterThan(steps.findIndex((s) => s.run?.includes("scripts/sign-host-files.mjs")));
      expect(at).toBeLessThan(steps.findIndex((s) => s.name === "Publish to gh-pages"));
      const exec = (answer: 0 | 1) => {
        const dir = tmp();
        for (const d of ["scripts/lib", "out/host/1.2.3", "attestation"]) mkdirSync(join(dir, d), { recursive: true });
        copyFileSync(join(REPO_ROOT, "scripts", "lib", "hostfiles.sh"), join(dir, "scripts", "lib", "hostfiles.sh"));
        writeFileSync(join(dir, "scripts", "lib", "provenance.sh"), `pv_check_host_files() { echo "asked $*"; PV_ERROR="not the list"; return ${answer}; }\n`);
        writeFileSync(join(dir, "out", "host", "1.2.3", "HOSTFILES"), "list\n");
        writeFileSync(join(dir, "attestation", "HOSTFILES.sigstore.json"), "bundle\n");
        const r = spawnSync("bash", ["-c", steps[at].run!], { cwd: dir, encoding: "utf8", env: { ...process.env, VERSION: "1.2.3" } });
        return { ...r, published: existsSync(join(dir, "out", "host", "1.2.3", "HOSTFILES.sigstore.json")) };
      };
      expect(exec(0)).toMatchObject({ status: 0, stdout: "asked out/host/1.2.3/HOSTFILES attestation/HOSTFILES.sigstore.json 1.2.3\n", published: true });
      expect(exec(1)).toMatchObject({ status: 1, published: false, stderr: expect.stringContaining("::error::not the list") });
    });

    it("publishing the same version again keeps a good published attestation, replaces a bad one, adds a missing one, and still refuses other content", () => {
      const run = publishSteps().find((s) => s.name === "Publish to gh-pages")!.run!;
      const root = tmp();
      const git = (cwd: string, ...args: string[]) => {
        const r = spawnSync("git", args, { cwd, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
        return r.stdout;
      };
      const origin = join(root, "origin.git");
      git(root, "init", "-q", "--bare", "-b", "main", origin);
      const seed = join(root, "seed");
      git(root, "init", "-q", "-b", "main", seed);
      const who = ["-c", "user.name=Ömer AYDINOĞLU", "-c", "user.email=o.aydinoglu@simeray.com", "-c", "commit.gpgsign=false"];
      mkdirSync(join(seed, "scripts", "lib"), { recursive: true });
      copyFileSync(join(REPO_ROOT, "scripts", "lib", "hostfiles.sh"), join(seed, "scripts", "lib", "hostfiles.sh"));
      writeFileSync(join(seed, "scripts", "lib", "provenance.sh"), `pv_check_host_files() { [ "$1 $3" = "host/1.2.3/HOSTFILES 1.2.3" ] && ! grep -q broken "$2"; }\n`);
      git(seed, "add", ".");
      git(seed, ...who, "commit", "-q", "-m", "init");
      git(seed, "push", "-q", `file://${origin}`, "main");
      let n = 0;
      const publish = (compose: string, att: string | null) => {
        const dir = join(root, `run-${++n}`);
        git(root, "clone", "-q", `file://${origin}`, dir);
        const host = join(dir, "out", "host", "1.2.3");
        mkdirSync(join(host, "deploy"), { recursive: true });
        mkdirSync(join(dir, "out", "releases", "1.2.3"), { recursive: true });
        writeFileSync(join(dir, "out", "releases", "1.2.3", "RELEASE.json"), "{}\n");
        writeFileSync(join(dir, "out", "versions.json"), `{"run":${n}}\n`);
        writeFileSync(join(dir, "out", "versions.json.sig"), "sig\n");
        writeFileSync(join(host, "deploy", "docker-compose.yml"), compose);
        if (att !== null) writeFileSync(join(host, "HOSTFILES.sigstore.json"), att);
        return spawnSync("bash", ["-c", run], { cwd: dir, encoding: "utf8", env: { ...process.env, VERSION: "1.2.3", CHANNEL: "stable" } });
      };
      const live = (f: string) => git(origin, "show", `gh-pages:host/1.2.3/${f}`);
      expect(publish("a\n", null).status).toBe(0);
      expect(publish("a\n", "broken\n").status).toBe(0);
      expect(live("HOSTFILES.sigstore.json")).toBe("broken\n");
      expect(publish("a\n", "first\n").status).toBe(0);
      expect(live("HOSTFILES.sigstore.json")).toBe("first\n");
      expect(publish("a\n", "second\n").status).toBe(0);
      expect(live("HOSTFILES.sigstore.json")).toBe("first\n");
      const other = publish("b\n", "third\n");
      expect(other.status).toBe(1);
      expect(other.stderr).toContain("already published with different content");
      expect(live("deploy/docker-compose.yml")).toBe("a\n");
    });
  });

  it("stamps the OCI image.version label on every image build", () => {
    const steps = doc.jobs["build"].steps as Array<{ uses?: string; with?: Record<string, unknown> }>;
    const build = steps.find((s) => s.uses?.startsWith("docker/build-push-action"))!;
    expect(String(build.with?.labels)).toContain("org.opencontainers.image.version=${{ needs.meta.outputs.version }}");
  });

  it("stamps the commit as OCI revision and the commit's own time as created (the same value on a re-run of the release)", () => {
    const steps = doc.jobs["build"].steps as Array<{ uses?: string; with?: Record<string, unknown> }>;
    const labels = String(steps.find((s) => s.uses?.startsWith("docker/build-push-action"))!.with?.labels);
    expect(labels).toContain("org.opencontainers.image.revision=${{ github.sha }}");
    expect(labels).toContain("org.opencontainers.image.created=${{ needs.meta.outputs.created }}");
    expect(doc.jobs["meta"].outputs.created).toBe("${{ steps.created.outputs.created }}");
    const created = (doc.jobs["meta"].steps as Array<{ id?: string; run?: string }>).find((s) => s.id === "created")!;
    expect(created.run).toContain("git log -1 --format=%cI HEAD");
    expect(created.run).not.toMatch(/\bdate\b/);
  });

  it("every merge leg records its INDEX digest from the merge step and uploads it as image-digest-<name>", () => {
    const steps = doc.jobs["merge"].steps as Array<{
      name?: string;
      run?: string;
      uses?: string;
      if?: string;
      env?: Record<string, string>;
      with?: { name?: string; path?: string };
    }>;
    const record = steps.find((s) => s.name === "Record image index digest")!;
    expect(record).toBeTruthy();
    expect(record.if).toBeUndefined(); // ALL four legs (hub/web/updater/agent), not just the agent
    // The digest reaches the script through env (no expression injection) and is the merge step's index digest.
    expect(record.env?.DIGEST).toBe("${{ steps.index.outputs.digest }}");
    expect(record.run).not.toContain("steps.index.outputs.digest");
    expect(record.run).toContain("sha256:[0-9a-f]{64}"); // malformed/empty digest fails the leg
    expect(record.run).toContain("$NAME.digest");
    const upload = steps.find((s) => s.uses?.startsWith("actions/upload-artifact") && s.with?.name === "image-digest-${{ matrix.name }}")!;
    expect(upload).toBeTruthy();
    expect(upload.if).toBeUndefined();
    expect(upload.with?.path).toBe("${{ matrix.name }}.digest");
    // Ordered AFTER the (untouched) attest step, so a failed attestation never leaves a recorded digest behind.
    const order = (pred: (s: (typeof steps)[number]) => boolean) => steps.findIndex(pred);
    expect(order((s) => s.name === "Record image index digest")).toBeGreaterThan(
      order((s) => !!s.uses?.startsWith("actions/attest-build-provenance")),
    );
  });

  it("publish-manifest downloads all image digests and signs them in with --require-digests", () => {
    const steps = doc.jobs["publish-manifest"].steps as Array<{
      run?: string;
      uses?: string;
      with?: { name?: string; pattern?: string; path?: string; "merge-multiple"?: boolean };
    }>;
    const dl = steps.find((s) => s.uses?.startsWith("actions/download-artifact") && s.with?.pattern === "image-digest-*")!;
    expect(dl).toBeTruthy();
    expect(dl.with?.["merge-multiple"]).toBe(true);
    // the existing agent per-arch digest download is untouched
    expect(steps.some((s) => s.uses?.startsWith("actions/download-artifact") && s.with?.name === "agent-digests")).toBe(true);
    const sign = steps.find((s) => s.run?.includes("scripts/sign-manifest.mjs"))!.run!;
    for (const flag of ["--hub-digest", "--web-digest", "--updater-digest", "--agent-index-digest", "--require-digests true"]) {
      expect(sign).toContain(flag);
    }
    // every digest file is read through the fail-closed reader (set -e + non-empty check)
    for (const n of ["hub", "web", "updater", "agent"]) expect(sign).toContain(`read_digest ${n}`);
  });

  it("has a publish-manifest job that signs + publishes to gh-pages after the images build", () => {
    const job = doc.jobs["publish-manifest"];
    expect(job).toBeTruthy();
    expect(job.needs).toEqual(["build-push", "attest-host-files"]);
    expect(job.permissions?.contents).toBe("write"); // needs to push gh-pages
    const steps = job.steps as Array<{ run?: string; uses?: string; env?: Record<string, string> }>;
    const runs = steps.map((s) => s.run ?? "").join("\n");
    expect(runs).toContain("scripts/sign-manifest.mjs");
    expect(runs).toContain("origin gh-pages"); // reads current from + publishes to gh-pages
    expect(runs).toContain("git push origin gh-pages");
    // The signing key comes from a secret, never inlined.
    expect(steps.some((s) => s.env?.UPDATE_SIGNING_KEY?.includes("secrets.UPDATE_SIGNING_KEY"))).toBe(true);
    // The current manifest is read from the git branch (trust root = repo write), not an HTTP fetch.
    expect(runs).toContain("git show origin/gh-pages:versions.json");
  });
});

describe("release gate (CI must pass + the commit must be on main)", () => {
  const ciRaw = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const relDoc = parseYaml(readFileSync(WORKFLOW, "utf8")) as any;

  it("ci.yml exposes workflow_call so the release can re-run the exact same suite", () => {
    // A tag push does not match ci.yml's branch trigger, so the release must be able to CALL it.
    expect(ciRaw).toContain("workflow_call");
  });

  it("release.yml runs CI as a reusable workflow before building images", () => {
    const ci = relDoc.jobs["ci"];
    expect(ci).toBeTruthy();
    expect(ci.uses).toBe("./.github/workflows/ci.yml");
  });

  it("release.yml guards that the released commit is an ancestor of main", () => {
    const guard = relDoc.jobs["guard"];
    expect(guard).toBeTruthy();
    const runs = (guard.steps as Array<{ run?: string }>).map((s) => s.run ?? "").join("\n");
    expect(runs).toContain("merge-base");
    expect(runs).toContain("--is-ancestor");
  });

  it("the build chain waits for BOTH the CI gate and the main-ancestor guard", () => {
    const meta = relDoc.jobs["meta"].needs;
    const arr = Array.isArray(meta) ? meta : [meta];
    expect(arr).toContain("ci");
    expect(arr).toContain("guard");
    // meta -> build -> merge -> build-push: nothing builds or signs without passing through meta.
    expect(relDoc.jobs["build"].needs).toEqual(["meta"]);
    expect(relDoc.jobs["merge"].needs).toEqual(["meta", "build"]);
    expect(relDoc.jobs["build-push"].needs).toEqual(["meta", "merge"]);
  });

  it("ci + guard run read-only, so unvetted test code never holds a publish token", () => {
    expect(relDoc.jobs["ci"].permissions?.contents).toBe("read");
    expect(relDoc.jobs["ci"].permissions?.packages).toBeUndefined();
    expect(relDoc.jobs["guard"].permissions?.contents).toBe("read");
    // ci does not even run on an off-main commit.
    expect(relDoc.jobs["ci"].needs).toBe("guard");
  });

  it("every publishing job stays transitively behind the gate", () => {
    expect(relDoc.jobs["publish-manifest"].needs).toEqual(["build-push", "attest-host-files"]);
    expect(relDoc.jobs["attest-host-files"].needs).toEqual(["meta", "build-push"]);
    const ghr = relDoc.jobs["github-release"].needs;
    const arr = Array.isArray(ghr) ? ghr : [ghr];
    expect(arr).toContain("build-push");
    expect(arr).toContain("publish-manifest");
  });

  it("builds/signs/releases the vetted SHA, not a possibly-moved tag ref", () => {
    for (const job of ["meta", "build", "attest-host-files", "publish-manifest", "github-release", "guard"]) {
      const checkout = (relDoc.jobs[job].steps as Array<{ uses?: string; with?: { ref?: string } }>).find((s) =>
        s.uses?.startsWith("actions/checkout"),
      );
      expect(checkout?.with?.ref).toBe("${{ github.sha }}");
    }
  });

  it("passes the release ref through env (no expression injection in a run block)", () => {
    const ver = (relDoc.jobs["meta"].steps as Array<{ id?: string; run?: string; env?: Record<string, string> }>).find(
      (s) => s.id === "ver",
    )!;
    expect(ver.env?.REF).toContain("github.ref_name");
    expect(ver.run).toContain("$REF");
    expect(ver.run).not.toContain("github.ref_name");
  });
});
