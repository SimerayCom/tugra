import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adoptComposeImagesScript,
  carryComposeImages,
  composeCarryGroups,
  composeRunningImagesScript,
  dropComposeCarryScript,
  targetHasComposeImageScript,
  parseComposeImages,
  parseKeptRefs,
  tagComposeImageScript,
} from "./move-compose-images";

const H = (c: string) => `sha256:${c.repeat(64)}`;
const app = { id: "ckapp1", composeAdopt: null };

describe("a compose app's running images travel with the move (the stack no longer pulls whatever its tags point at today)", () => {
  it("the source lists the stack's running containers by the compose project label, read-only", () => {
    const s = composeRunningImagesScript(app);
    expect(s).toContain("label=com.docker.compose.project=tugra_ckapp1");
    expect(s).toContain("TUGRA_CIMG");
    expect(s).not.toMatch(/docker (stop|rm|rmi|tag|run|pull)/);
  });

  it("parses one line per container and ignores anything else (also a forged line with a bad id or ref)", () => {
    const out = [
      `TUGRA_CIMG web ${H("a")} nginx:1.25`,
      `TUGRA_CIMG worker ${H("b")} ghcr.io/acme/worker:2`,
      `TUGRA_CIMG bad sha256:short nginx`,
      `TUGRA_CIMG evil ${H("c")} nginx;reboot`,
      "noise",
    ].join("\n");
    expect(parseComposeImages(out)).toEqual([
      { service: "web", id: H("a"), ref: "nginx:1.25" },
      { service: "worker", id: H("b"), ref: "ghcr.io/acme/worker:2" },
    ]);
  });

  it("groups by image id (replicas of one service and services sharing an image travel once) and names each group's exact local tag", () => {
    const groups = composeCarryGroups(app, [
      { service: "web", id: H("a"), ref: "nginx:1.25" },
      { service: "web", id: H("a"), ref: "nginx:1.25" },
      { service: "web2", id: H("a"), ref: "nginx:stable" },
      { service: "worker", id: H("b"), ref: "acme/worker:2" },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ id: H("a"), refs: ["nginx:1.25", "nginx:stable"] });
    expect(groups[0].exact).toBe("localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa");
    expect(groups[1].refs).toEqual(["acme/worker:2"]);
  });

  it("an image that is already a Tugra exact tag, a digest pin or a bare id has no name to give the target and is left to the existing paths", () => {
    const groups = composeCarryGroups(app, [
      { service: "a", id: H("a"), ref: "localhost/tugra-exact/app-other:0123456789ab" },
      { service: "b", id: H("b"), ref: `nginx@${H("1")}` },
      { service: "c", id: H("c"), ref: "0123456789abcdef" },
    ]);
    expect(groups).toEqual([]);
  });

  it("the source tags the exact id for the travel; the target names it as each service's ref only where that ref is free, and says which it kept", () => {
    const exact = "localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa";
    expect(tagComposeImageScript(H("a"), exact)).toBe(`set -e\ndocker tag '${H("a")}' '${exact}'`);
    const adopt = adoptComposeImagesScript(exact, H("a"), ["nginx:1.25", "nginx:stable"]);
    expect(adopt).toContain(`docker tag '${exact}' 'nginx:1.25'`);
    expect(adopt).toContain("TUGRA_CIMG_KEPT");
    expect(adopt).toContain(`docker rmi '${exact}'`);
    expect(dropComposeCarryScript([exact])).toBe(`docker rmi '${exact}' >/dev/null 2>&1 || true`);
  });

  it("the target check is read-only and true only when EVERY ref names this image", () => {
    const s = targetHasComposeImageScript(H("a"), ["nginx:1.25", "nginx:stable"]);
    expect(s).toContain("&&");
    expect(s).not.toMatch(/docker (tag|rmi|pull|run|rm)/);
    const dir = mkdtempSync(join(tmpdir(), "tugra-cimg-has-"));
    try {
      writeFileSync(join(dir, "docker"), `#!/bin/bash\ncase "$5" in nginx:1.25) echo ${H("a")};; nginx:stable) echo ${H("b")};; *) exit 1;; esac\n`);
      chmodSync(join(dir, "docker"), 0o755);
      const run = (refs: string[]) => spawnSync("bash", ["-c", targetHasComposeImageScript(H("a"), refs)], { env: { PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" }).stdout;
      expect(run(["nginx:1.25"])).toContain("TUGRA_CIMG_HAS");
      expect(run(["nginx:1.25", "nginx:stable"])).not.toContain("TUGRA_CIMG_HAS"); // stable is another image there
      expect(run(["missing:1"])).not.toContain("TUGRA_CIMG_HAS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the adopt script, run against a fake docker: free refs are tagged, a ref the target already holds with ANOTHER image is never moved", () => {
    const dir = mkdtempSync(join(tmpdir(), "tugra-cimg-"));
    try {
      const log = join(dir, "log");
      writeFileSync(log, "");
      // target holds nginx:stable as another image (id bbbb...), nothing else
      writeFileSync(
        join(dir, "docker"),
        `#!/bin/bash\necho "$*" >> "${log}"\nif [ "$1" = image ] && [ "$2" = inspect ]; then\n  case "$5" in nginx:stable) echo ${H("b")};; *) exit 1;; esac\nfi\nexit 0\n`,
      );
      chmodSync(join(dir, "docker"), 0o755);
      const exact = "localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa";
      const r = spawnSync("bash", ["-c", adoptComposeImagesScript(exact, H("a"), ["nginx:1.25", "nginx:stable"])], { env: { PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
      expect(r.status).toBe(0);
      const calls = readFileSync(log, "utf8");
      expect(calls).toContain(`tag ${exact} nginx:1.25`);
      expect(calls).not.toContain(`tag ${exact} nginx:stable`);
      expect(parseKeptRefs(r.stdout)).toEqual(["nginx:stable"]);
      expect(calls).toContain(`rmi ${exact}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("carryComposeImages: the orchestration, with every host and the carrier faked", () => {
  const mk = (over: { listing?: { exitCode: number; output: string }; ensure?: (ref: string, idx: number) => Promise<void>; adopt?: string } = {}) => {
    const cmds: Array<{ server: string; script: string }> = [];
    const ensured: string[] = [];
    const notes: string[] = [];
    const deps = {
      cmd: jest.fn(async (server: string, script: string) => {
        cmds.push({ server, script });
        if (script.includes("TUGRA_CIMG ") || script.includes("com.docker.compose.project")) return over.listing ?? { exitCode: 0, output: `TUGRA_CIMG web ${H("a")} nginx:1.25\nTUGRA_CIMG worker ${H("b")} acme/worker:2\n` };
        if (script.includes("TUGRA_CIMG_KEPT") || script.includes("TUGRA_CIMG_TAGGED")) return { exitCode: 0, output: over.adopt ?? "" };
        return { exitCode: 0, output: "" };
      }),
      ensure: jest.fn(async (ref: string, idx: number) => {
        ensured.push(`${ref}#${idx}`);
        await over.ensure?.(ref, idx);
      }),
      note: (l: string) => void notes.push(l),
    };
    return { deps, cmds, ensured, notes };
  };

  it("tags each distinct image on the source, carries it, names it on the target, and tidies the source's travel tags", async () => {
    const t = mk();
    const r = await carryComposeImages(t.deps, app, "s1", "s2", 3);
    expect(r).toEqual({ carried: 2, kept: [] });
    expect(t.ensured).toEqual(["localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa#3", "localhost/tugra-exact/app-ckapp1:bbbbbbbbbbbb#4"]);
    expect(t.cmds.filter((c) => c.server === "s2").every((c) => c.script.includes("docker tag") || c.script.startsWith("if "))).toBe(true); // the adopt, after a read-only has-it check
    const last = t.cmds[t.cmds.length - 1];
    expect(last).toMatchObject({ server: "s1" });
    expect(last.script).toContain("docker rmi");
  });

  it("an image the target already holds under every ref (an earlier step of the same project move carried it) is not sent again", async () => {
    const t = mk();
    const orig = t.deps.cmd.getMockImplementation()!;
    t.deps.cmd.mockImplementation(async (server: string, script: string) => (script.includes("TUGRA_CIMG_HAS") && script.startsWith("if ") ? { exitCode: 0, output: "TUGRA_CIMG_HAS\n" } : orig(server, script)));
    const r = await carryComposeImages(t.deps, app, "s1", "s2", 0);
    expect(r.carried).toBe(2);
    expect(t.ensured).toEqual([]);
    expect(t.cmds.some((c) => c.script.includes("docker tag"))).toBe(false);
  });

  it("nothing running (or an unreadable listing) carries nothing and is not an error: the stack pulls as before", async () => {
    expect(await carryComposeImages(mk({ listing: { exitCode: 0, output: "" } }).deps, app, "s1", "s2", 0)).toEqual({ carried: 0, kept: [] });
    expect(await carryComposeImages(mk({ listing: { exitCode: 1, output: "boom" } }).deps, app, "s1", "s2", 0)).toEqual({ carried: 0, kept: [] });
  });

  it("refs the target kept (it holds another image under them) are reported back", async () => {
    const t = mk({ adopt: "TUGRA_CIMG_KEPT nginx:1.25\n" });
    const r = await carryComposeImages(t.deps, app, "s1", "s2", 0);
    expect(r.kept).toEqual(["nginx:1.25"]);
  });

  it("an image that cannot be carried (too large, no space, changed) is skipped and noted; the others still travel", async () => {
    const t = mk({ ensure: async (ref) => { if (ref.endsWith("aaaaaaaaaaaa")) throw Object.assign(new Error("too big"), { reason: "too_large" }); } });
    const r = await carryComposeImages(t.deps, app, "s1", "s2", 0);
    expect(r.carried).toBe(1);
    expect(t.notes.join("\n")).toContain("could not be carried");
  });

  it("an agent that goes offline is not swallowed", async () => {
    const t = mk({ ensure: async () => { throw Object.assign(new Error("offline"), { reason: "agent_offline" }); } });
    await expect(carryComposeImages(t.deps, app, "s1", "s2", 0)).rejects.toMatchObject({ reason: "agent_offline" });
  });
});
