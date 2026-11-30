import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLocalTagCheckScript, buildLocalTagScript, buildLocalUntagScript, parseLocalTags } from "./inplace-guard";
import { isLocalExactRef, isLocalRefOfRecord, localExactRef, sameImageName } from "../importer/exact-image";

const ID = `sha256:${"5".repeat(64)}`;
const ID2 = `sha256:${"6".repeat(64)}`;
const TAG = `localhost/tugra-exact/app-appweb:${"5".repeat(12)}`;
const T = { id: ID, tag: TAG };

describe("local tag names", () => {
  it("are localhost/tugra-exact/<kind>-<record id>:<first 12 hex of the id>, validated", () => {
    expect(localExactRef("app", "appweb", ID)).toBe(TAG);
    expect(localExactRef("database", "Db1", ID)).toBe(`localhost/tugra-exact/database-db1:${"5".repeat(12)}`);
    expect(localExactRef("service", "x y", ID)).toBeNull();
    expect(localExactRef("app", "a", "sha256:abc")).toBeNull();
    expect(isLocalExactRef(TAG)).toBe(true);
    expect(isLocalExactRef("localhost/tugra-exact/other:1")).toBe(false);
    expect(isLocalExactRef("ghcr.io/x/localhost/tugra-exact/app-a:1")).toBe(false);
    expect(isLocalRefOfRecord(TAG, "app", "appweb")).toBe(true);
    expect(isLocalRefOfRecord(TAG, "app", "other")).toBe(false);
    expect(isLocalRefOfRecord(TAG, "database", "appweb")).toBe(false);
    expect(sameImageName("docker.io/library/redis:7.2", "redis:7.2")).toBe(true);
    expect(sameImageName("redis", "redis:latest")).toBe(true);
    expect(sameImageName("redis:7.2", "redis:7.4")).toBe(false);
  });
});

describe("the local tag scripts", () => {
  it("accept only an image id and a tag that belongs to it", () => {
    expect(() => buildLocalTagScript([{ id: ID, tag: `localhost/tugra-exact/app-appweb:${"6".repeat(12)}` }])).toThrow("invalid local tag");
    expect(() => buildLocalTagScript([{ id: "nginx", tag: TAG }])).toThrow();
    expect(() => buildLocalTagScript([{ id: ID, tag: "nginx:latest" }])).toThrow();
    expect(() => buildLocalUntagScript([{ id: ID, tag: "x'; rm -rf /" }])).toThrow();
  });
  it("tag and check never pull, remove or start anything; the untag removes a name only after checking it names the recorded id", () => {
    for (const s of [buildLocalTagScript([T]), buildLocalTagCheckScript([T])]) expect(s).not.toMatch(/docker\s+(pull|rm|rmi|run|start|create)\b/);
    const u = buildLocalUntagScript([T]);
    expect(u).toContain('[ "$cur" = "$1" ] ||');
    expect(u).not.toMatch(/docker\s+(pull|rm|run|start|create)\b/);
    expect(u).not.toMatch(/rmi\s+(-f|--force)/); // never forced
  });
  it("parse what the host says, and nothing else", () => {
    expect(parseLocalTags(`TUGRA_IP_LTAG|${TAG}|ok`, [T])?.get(TAG)).toBe("ok");
    expect(parseLocalTags("", [T])).toBeNull();
    expect(parseLocalTags(`TUGRA_IP_LTAG|${TAG}|weird`, [T])).toBeNull();
    expect(parseLocalTags(`TUGRA_IP_LTAG|${TAG}|ok\n…(truncated)`, [T])).toBeNull();
  });

  const bashOk = spawnSync("bash", ["-c", "echo ok"]).stdout?.toString().trim() === "ok";
  (bashOk ? describe : describe.skip)("on a box (real bash + fake docker)", () => {
    let dir: string;
    // images: one id per line. tags: "<tag> <id>". running / stopped: ids of images a running / stopped container uses.
    const FAKE = `#!/bin/bash
echo "$*" >> "$BOX/log"
idof() { if grep -qxF "$1" "$BOX/images" 2>/dev/null; then echo "$1"; else awk -v t="$1" '$1==t{print $2}' "$BOX/tags" 2>/dev/null | head -n1; fi; }
case "$1" in
  image)
    [ "$2" = inspect ] || exit 1
    if [ "$3" = "-f" ]; then i="$(idof "$5")"; [ -n "$i" ] && echo "$i"; [ -n "$i" ]; exit $?; fi
    [ -n "$(idof "$3")" ]; exit $?;;
  tag)
    grep -qxF "$2" "$BOX/images" || exit 1
    [ -n "$FAIL_TAG" ] && exit 1
    echo "$3 $2" >> "$BOX/tags"; exit 0;;
  ps)
    for a in "$@"; do case "$a" in ancestor=*) id="\${a#ancestor=}";; esac; done
    grep -qxF "$id" "$BOX/running" 2>/dev/null && echo c1; exit 0;;
  rmi)
    force=0; [ "$2" = "-f" ] && { force=1; shift; }
    tag="$2"; id="$(awk -v t="$tag" '$1==t{print $2}' "$BOX/tags")"
    [ -n "$id" ] || exit 1
    others=$(awk -v t="$tag" -v i="$id" '$2==i && $1!=t' "$BOX/tags" | wc -l | tr -d ' ')
    run=0; grep -qxF "$id" "$BOX/running" 2>/dev/null && run=1
    stp=0; grep -qxF "$id" "$BOX/stopped" 2>/dev/null && stp=1
    drop() { grep -vE "^$tag " "$BOX/tags" > "$BOX/tags.n"; mv "$BOX/tags.n" "$BOX/tags"; }
    if [ "$others" != 0 ]; then drop; exit 0; fi
    if [ "$run" = 1 ]; then [ "$force" = 1 ] && drop; exit 1; fi
    if [ "$stp" = 1 ]; then [ "$force" = 1 ] && { drop; grep -vxF "$id" "$BOX/images" > "$BOX/images.n"; mv "$BOX/images.n" "$BOX/images"; exit 0; }; exit 1; fi
    drop; exit 0;;
esac
exit 1
`;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "tugra-ltag-"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "docker"), FAKE);
      chmodSync(join(dir, "docker"), 0o755);
      for (const f of ["images", "tags", "running", "stopped", "log"]) writeFileSync(join(dir, f), "");
      writeFileSync(join(dir, "images"), `${ID}\n`);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const bash = (script: string, env: Record<string, string> = {}): string => spawnSync("bash", ["-s"], { input: script, env: { PATH: `${dir}:${process.env.PATH}`, BOX: dir, ...env }, encoding: "utf8" }).stdout;
    const file = (f: string): string => readFileSync(join(dir, f), "utf8");

    it("names an image that has no tag, and is idempotent", () => {
      expect(bash(buildLocalTagScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|ok`);
      expect(file("tags")).toBe(`${TAG} ${ID}\n`);
      expect(bash(buildLocalTagScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|ok`);
      expect(file("log").match(/^tag /gm)).toHaveLength(1);
      expect(bash(buildLocalTagCheckScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|ok`);
    });
    it("an image that is not on the box is absent, a tag that cannot be made is failed, and a tag that names another image is never moved", () => {
      expect(bash(buildLocalTagScript([{ id: ID2, tag: `localhost/tugra-exact/app-appweb:${"6".repeat(12)}` }])).trim()).toBe(`TUGRA_IP_LTAG|localhost/tugra-exact/app-appweb:${"6".repeat(12)}|absent`);
      expect(bash(buildLocalTagScript([T]), { FAIL_TAG: "1" }).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|failed`);
      writeFileSync(join(dir, "tags"), `${TAG} ${ID2}\n`);
      expect(bash(buildLocalTagScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|foreign`);
      expect(file("tags")).toBe(`${TAG} ${ID2}\n`);
      expect(bash(buildLocalTagCheckScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|failed`);
    });
    it("the untag drops the name when docker allows it: another name, or no container that uses the image", () => {
      bash(buildLocalTagScript([T]));
      expect(bash(buildLocalUntagScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|ok`);
      expect(file("tags")).toBe("");
      expect(file("images")).toBe(`${ID}\n`);
      // a second name keeps the image under another name: ours goes even with a container running
      bash(buildLocalTagScript([T]));
      writeFileSync(join(dir, "tags"), `${file("tags")}other:1 ${ID}\n`);
      writeFileSync(join(dir, "running"), `${ID}\n`);
      expect(bash(buildLocalUntagScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|ok`);
      expect(file("tags")).toBe(`other:1 ${ID}\n`);
    });
    it("never forced: while a container uses the image under no other name docker refuses, the name stays (recorded, harmless) and the image is never deleted", () => {
      bash(buildLocalTagScript([T]));
      for (const f of ["running", "stopped"]) {
        writeFileSync(join(dir, f), `${ID}\n`);
        expect(bash(buildLocalUntagScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|failed`);
        expect(file("tags")).toBe(`${TAG} ${ID}\n`);
        expect(file("images")).toBe(`${ID}\n`);
        writeFileSync(join(dir, f), "");
      }
      expect(file("log")).not.toContain("rmi -f");
      expect(bash(buildLocalUntagScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|ok`); // once nothing uses it, a later give-back takes the name
    });
    it("a name that is gone, or that names another image, is nothing of ours to remove", () => {
      expect(bash(buildLocalUntagScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|ok`);
      writeFileSync(join(dir, "tags"), `${TAG} ${ID2}\n`);
      writeFileSync(join(dir, "images"), `${ID}\n${ID2}\n`);
      expect(bash(buildLocalUntagScript([T])).trim()).toBe(`TUGRA_IP_LTAG|${TAG}|ok`);
      expect(file("tags")).toBe(`${TAG} ${ID2}\n`);
      expect(file("log")).not.toContain("rmi");
    });
  });
});
