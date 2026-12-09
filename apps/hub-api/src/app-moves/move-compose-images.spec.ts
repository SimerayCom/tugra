import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  carryComposeImages,
  composeCarryGroups,
  composeRunningImagesScript,
  dropComposeCarryScript,
  targetHasComposeImageScript,
  parseComposeImages,
  tagComposeImageScript,
  targetHoldsComposeImageScript,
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

  it("the source tags the exact id for the travel and drops that tag after; the target is only ever ASKED whether it holds the move's own ref", () => {
    const exact = "localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa";
    expect(tagComposeImageScript(H("a"), exact)).toBe(`set -e\ndocker tag '${H("a")}' '${exact}'`);
    expect(dropComposeCarryScript([exact])).toBe(`docker rmi '${exact}' >/dev/null 2>&1 || true`);
    expect(targetHoldsComposeImageScript(H("a"), exact)).not.toMatch(/docker (tag|rmi|pull|run|rm)/);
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
});

describe("carryComposeImages: the orchestration, with every host and the carrier faked", () => {
  const mk = (over: { listing?: { exitCode: number; output: string }; ensure?: (ref: string, idx: number) => Promise<void> } = {}) => {
    const cmds: Array<{ server: string; script: string }> = [];
    const ensured: string[] = [];
    const notes: string[] = [];
    const deps = {
      cmd: jest.fn(async (server: string, script: string) => {
        cmds.push({ server, script });
        if (script.includes("TUGRA_CIMG ") || script.includes("com.docker.compose.project")) return over.listing ?? { exitCode: 0, output: `TUGRA_CIMG web ${H("a")} nginx:1.25\nTUGRA_CIMG worker ${H("b")} acme/worker:2\n` };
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

  it("tags each distinct image on the source, carries it, checks it sits under the move's own ref on the target, and tidies the source's travel tags", async () => {
    const t = mk();
    const r = await carryComposeImages(t.deps, app, "s1", "s2", 3);
    expect(r).toEqual({ carried: 2, created: ["localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa", "localhost/tugra-exact/app-ckapp1:bbbbbbbbbbbb"], refs: { web: { exact: "localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa", original: "nginx:1.25", created: true }, worker: { exact: "localhost/tugra-exact/app-ckapp1:bbbbbbbbbbbb", original: "acme/worker:2", created: true } } });
    expect(t.ensured).toEqual(["localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa#3", "localhost/tugra-exact/app-ckapp1:bbbbbbbbbbbb#4"]);
    expect(t.cmds.filter((c) => c.server === "s2").every((c) => !/docker (tag|rmi|pull|rm|run)/.test(c.script))).toBe(true); // the target is only asked, never written to
    const last = t.cmds[t.cmds.length - 1];
    expect(last).toMatchObject({ server: "s1" });
    expect(last.script).toContain("docker rmi");
  });

  it("an image the target already holds under the move's own ref (an earlier step of the same project move carried it) is not sent again, and still reported", async () => {
    const t = mk();
    const orig = t.deps.cmd.getMockImplementation()!;
    t.deps.cmd.mockImplementation(async (server: string, script: string) => (script.includes("TUGRA_CIMG_HAS") && script.startsWith("if ") ? { exitCode: 0, output: "TUGRA_CIMG_HAS\n" } : orig(server, script)));
    const r = await carryComposeImages(t.deps, app, "s1", "s2", 0);
    expect(r.carried).toBe(2);
    expect(r.refs).toEqual({ web: { exact: "localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa", original: "nginx:1.25" }, worker: { exact: "localhost/tugra-exact/app-ckapp1:bbbbbbbbbbbb", original: "acme/worker:2" } });
    expect(t.ensured).toEqual([]);
    expect(t.cmds.some((c) => c.script.includes("docker tag"))).toBe(false);
  });

  it("nothing running (or an unreadable listing) carries nothing and is not an error: the stack pulls as before", async () => {
    expect(await carryComposeImages(mk({ listing: { exitCode: 0, output: "" } }).deps, app, "s1", "s2", 0)).toEqual({ carried: 0, refs: {}, created: [] });
    expect(await carryComposeImages(mk({ listing: { exitCode: 1, output: "boom" } }).deps, app, "s1", "s2", 0)).toEqual({ carried: 0, refs: {}, created: [] });
  });

  it("an image the carrier reports as delivered but the target does not hold under the move's ref is not claimed as carried", async () => {
    const t = mk();
    const orig = t.deps.cmd.getMockImplementation()!;
    t.deps.cmd.mockImplementation(async (server: string, script: string) => (script.startsWith('[ "$(docker image inspect') ? { exitCode: 1, output: "" } : orig(server, script)));
    const r = await carryComposeImages(t.deps, app, "s1", "s2", 0);
    expect(r.carried).toBe(0);
    expect(r.refs).toEqual({});
    expect(r.created.length).toBe(2); // attempted tags stay listed: a rollback removes whatever of them did land
    expect(t.notes.join("\n")).toContain("could not be carried");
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

describe("a carried image stays under the move's own ref: no shared ref is ever written, whatever another app does meanwhile", () => {
  const EXACT_A = "localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa";
  const EXACT_B = "localhost/tugra-exact/app-ckapp1:bbbbbbbbbbbb";
  const OWN = /^localhost\/tugra-exact\/app-ckapp1:[0-9a-f]{12}$/;

  /** Every script the carry sends runs for REAL in bash against a fake docker that logs each call. On the target another app's pull has
   *  just created `nginx:1.25` (a different image) - the window between the old check and the old write. */
  function realHosts() {
    const dir = mkdtempSync(join(tmpdir(), "tugra-cimg-own-"));
    const log = join(dir, "log");
    writeFileSync(log, "");
    // `image inspect`: another app's `nginx:1.25` exists (another image); a move-owned ref answers only once the carrier delivered it (a marker file)
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/bash\necho "$*" >> "${log}"\nif [ "$1" = image ] && [ "$2" = inspect ]; then\n  case "$5" in nginx:1.25) echo ${H("f")};; localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa) [ -f "${dir}/got-a" ] && echo ${H("a")} || exit 1;; localhost/tugra-exact/app-ckapp1:bbbbbbbbbbbb) [ -f "${dir}/got-b" ] && echo ${H("b")} || exit 1;; *) exit 1;; esac\nfi\nexit 0\n`,
    );
    chmodSync(join(dir, "docker"), 0o755);
    const listing = `TUGRA_CIMG web ${H("a")} nginx:1.25\nTUGRA_CIMG worker ${H("b")} acme/worker:2\n`;
    const deps = {
      cmd: async (_server: string, script: string) => {
        if (script.includes("com.docker.compose.project") && script.includes("TUGRA_CIMG ")) return { exitCode: 0, output: listing };
        const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
        return { exitCode: r.status ?? 1, output: r.stdout };
      },
      ensure: async (ref: string) => void writeFileSync(join(dir, ref.endsWith("aaaaaaaaaaaa") ? "got-a" : "got-b"), ""),
      note: () => undefined,
    };
    return { dir, deps, calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
  }

  it("every tag / untag the carry performs, on either host, names only a move-owned ref", async () => {
    const h = realHosts();
    try {
      await carryComposeImages(h.deps, app, "s1", "s2", 0);
      const writes = h.calls().filter((c) => /^(tag|rmi|pull|rm|load|run) /.test(c));
      expect(writes.length).toBeGreaterThan(0);
      for (const c of writes) {
        const refs = c.split(" ").slice(1).filter((a) => !/^(sha256:[0-9a-f]{64}|-[a-z])$/.test(a));
        for (const ref of refs) expect(ref).toMatch(OWN); // never nginx:1.25 / acme/worker:2 (shared refs another app may hold)
      }
      expect(h.calls().some((c) => /(^| )nginx:1\.25( |$)/.test(c) && /^(tag|rmi) /.test(c))).toBe(false);
    } finally {
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  it("the carried image is KEPT on the target under its own ref (the deploy uses it): the target is never told to remove it", async () => {
    const h = realHosts();
    try {
      await carryComposeImages(h.deps, app, "s1", "s2", 0);
      // the only untag is the source's travel tag; none of the target's tags is dropped
      const rmis = h.calls().filter((c) => c.startsWith("rmi "));
      expect(rmis).toHaveLength(1);
    } finally {
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  it("reports which move-owned ref each service must run (service -> ref), also for an image the target already held", async () => {
    const h = realHosts();
    try {
      const r = await carryComposeImages(h.deps, app, "s1", "s2", 0);
      expect(r.refs).toEqual({ web: { exact: EXACT_A, original: "nginx:1.25", created: true }, worker: { exact: EXACT_B, original: "acme/worker:2", created: true } });
    } finally {
      rmSync(h.dir, { recursive: true, force: true });
    }
  });
});

describe("a second move of the same app carries the images it runs from the move-owned tags", () => {
  const EXACT_A = "localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa";
  const H2 = (c: string) => `sha256:${c.repeat(64)}`;
  // after the first move the containers' Config.Image is the move's own tag; the app's durable record remembers what the compose declared
  const running = `TUGRA_CIMG web ${H2("a")} ${EXACT_A}\nTUGRA_CIMG worker ${H2("b")} acme/worker:2\n`;
  const prior = { serverId: "s1", services: { web: { exact: EXACT_A, original: "nginx:1.25" } } };

  it("the group of an image running under the app's own exact tag keeps the ORIGINAL ref the compose declares", () => {
    const groups = composeCarryGroups({ id: "ckapp1", composeCarry: prior, serverId: "s1" } as never, parseComposeImages(running));
    expect(groups.map((g) => [g.id, g.exact, g.refs])).toEqual([[H2("a"), EXACT_A, ["nginx:1.25"]], [H2("b"), "localhost/tugra-exact/app-ckapp1:bbbbbbbbbbbb", ["acme/worker:2"]]]);
  });

  it("without a record of the original (or from another server / another app) such an image is still left to the existing paths", () => {
    expect(composeCarryGroups({ id: "ckapp1" }, parseComposeImages(running)).map((g) => g.id)).toEqual([H2("b")]);
    expect(composeCarryGroups({ id: "ckapp1", composeCarry: { ...prior, serverId: "s9" }, serverId: "s1" } as never, parseComposeImages(running)).map((g) => g.id)).toEqual([H2("b")]);
    const foreign = `TUGRA_CIMG web ${H2("a")} localhost/tugra-exact/app-other:aaaaaaaaaaaa\n`;
    expect(composeCarryGroups({ id: "ckapp1", composeCarry: prior, serverId: "s1" } as never, parseComposeImages(foreign))).toEqual([]);
  });

  it("carryComposeImages carries it again and records both refs, so the next deploy still has its original to compare with", async () => {
    const cmds: string[] = [];
    const deps = {
      cmd: async (_s: string, script: string) => {
        cmds.push(script);
        if (script.includes("com.docker.compose.project") && script.includes("TUGRA_CIMG ")) return { exitCode: 0, output: running };
        return { exitCode: 0, output: "" };
      },
      ensure: async () => undefined,
      note: () => undefined,
    };
    const r = await carryComposeImages(deps, { id: "ckapp1", composeCarry: prior, serverId: "s1" } as never, "s1", "s3", 0);
    expect(r.refs.web).toMatchObject({ exact: EXACT_A, original: "nginx:1.25" });
    expect(r.refs.worker.original).toBe("acme/worker:2");
  });
});

describe("every tag is reported the moment the carry decides to create it", () => {
  const H4 = (c: string) => `sha256:${c.repeat(64)}`;
  const listing = `TUGRA_CIMG web ${H4("a")} nginx:1.25\nTUGRA_CIMG worker ${H4("b")} acme/worker:2\n`;
  const mkDeps = (over: { ensure?: (ref: string) => Promise<void>; has?: (script: string) => boolean } = {}) => {
    const seen: string[] = [];
    const deps = {
      cmd: async (_s: string, script: string) => {
        if (script.includes("com.docker.compose.project") && script.includes("TUGRA_CIMG ")) return { exitCode: 0, output: listing };
        if (script.startsWith("if ") && over.has?.(script)) return { exitCode: 0, output: "TUGRA_CIMG_HAS\n" };
        return { exitCode: 0, output: "" };
      },
      ensure: async (ref: string) => over.ensure?.(ref),
      created: (tag: string) => void seen.push(tag),
      note: () => undefined,
    };
    return { deps, seen };
  };

  it("a later image that fails with the agent offline leaves the earlier tag already reported (a rollback can still remove it)", async () => {
    const t = mkDeps({ ensure: async (ref) => { if (ref.endsWith("bbbbbbbbbbbb")) throw Object.assign(new Error("offline"), { reason: "agent_offline" }); } });
    await expect(carryComposeImages(t.deps as never, app, "s1", "s2", 0)).rejects.toMatchObject({ reason: "agent_offline" });
    expect(t.seen).toEqual(["localhost/tugra-exact/app-ckapp1:aaaaaaaaaaaa", "localhost/tugra-exact/app-ckapp1:bbbbbbbbbbbb"]);
  });

  it("only the refs THIS carry created are flagged `created` (one the target already held is not its to remove on a rollback)", async () => {
    const t = mkDeps({ has: (script) => script.includes("bbbbbbbbbbbb") });
    const r = await carryComposeImages(t.deps as never, app, "s1", "s2", 0);
    expect(r.refs.web).toMatchObject({ created: true });
    expect(r.refs.worker.created).toBeUndefined();
  });
});
