import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOVE_STAGING_ROOT, buildMoveApplyScript, parseMoveApplyOk, parseMovePacked } from "./app-move-scripts";
import { buildMoveDeltaApplyScript, buildMoveDeltaPackScript, buildMovePrecopyPackScript, parseMoveDeltaApplied, parseMoveDeltaPacked } from "./app-move-delta";

/**
 * Matrix row 97, the REAL scripts in a two-host shell lab (Linux: GNU find/stat/tar/awk, as the agent and the helper image use them): pre-copy while
 * the source changes, delta after it stops, and the proof. `docker run` runs its command locally with each mount mapped to a directory (a named
 * volume to `<host>/vols/<name>`, a host path to itself); the staging root is rewritten per host. Linux only (GNU `stat -c`, `split -d`).
 */
const MOVE_ID = "ckmovedeltaabcdefghijklmn";
const VOL = "tugra_appv_cdelta_data";
const linux = process.platform === "linux";

const DOCKER = `#!/bin/bash
V="$VOLROOT"; mkdir -p "$V"
cmd="$1"; shift
if [ "$cmd" = volume ]; then
  sub="$1"; shift
  while [ "$1" = "--label" ]; do shift 2; done
  case "$sub" in
    create) mkdir -p "$V/$1"; echo "$1"; exit 0 ;;
    inspect) [ -d "$V/$1" ]; exit $? ;;
    rm) [ -d "$V/$1" ] || exit 1; rm -rf "$V/$1"; exit 0 ;;
  esac
  exit 1
fi
[ "$cmd" = run ] || exit 1
mounts=()
while [ $# -gt 0 ]; do case "$1" in --rm|-i|--pull=never) shift ;; -v) mounts+=("$2"); shift 2 ;; --label) shift 2 ;; *) break ;; esac; done
shift # the image
out=()
for a in "$@"; do
  for m in "\${mounts[@]}"; do
    src="\${m%%:*}"; rest="\${m#*:}"; cpath="\${rest%%:*}"
    case "$src" in /*) host="$src" ;; *) host="$V/$src"; mkdir -p "$host" ;; esac
    # only a whole path component, as a real mount is seen (never "/data" inside "/tugra-delta/data.tar")
    a=$(CP="$cpath" HP="$host" perl -e '$_ = shift; s{\\Q$ENV{CP}\\E(?=[/ ;\\x27"]|$)}{$ENV{HP}}g; print' -- "$a")
  done
  out+=("$a")
done
exec "\${out[@]}"
`;

(linux ? describe : describe.skip)("a volume's short outage: pre-copy, delta, proof (matrix row 97)", () => {
  let root: string;
  let bin: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "tgdlt-"));
    bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), DOCKER);
    chmodSync(join(bin, "docker"), 0o755);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  let n = 0;
  function lab() {
    const dir = join(root, `lab${n++}`);
    const host = (name: string) => {
      const base = join(dir, name);
      mkdirSync(join(base, "vols", VOL), { recursive: true });
      mkdirSync(join(base, "app-moves"), { recursive: true });
      return {
        vol: join(base, "vols", VOL),
        staging: join(base, "app-moves"),
        run(script: string): { code: number; out: string } {
          const r = spawnSync("bash", ["-c", script.replaceAll(MOVE_STAGING_ROOT, join(base, "app-moves"))], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, VOLROOT: join(base, "vols") } });
          return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
        },
      };
    };
    // host dir names must not contain the container paths the docker stub rewrites (/data /tugra-list /tugra-delta)
    return { src: host("hostA"), dst: host("hostB") };
  }

  /** The parts the source packed, carried to the target's staging as the relay would, with the manifest the hub keeps. */
  function carry(l: ReturnType<typeof lab>, idx = 0): Array<{ size: number; sha256: string }> {
    const from = join(l.src.staging, MOVE_ID, String(idx));
    const to = join(l.dst.staging, MOVE_ID, String(idx));
    mkdirSync(to, { recursive: true });
    const sums = readFileSync(join(from, "sums"), "utf8").trim().split("\n").map((s) => s.split(/\s+/));
    return sums.map(([sha, name]) => {
      cpSync(join(from, name), join(to, name));
      return { size: readFileSync(join(from, name)).length, sha256: sha };
    });
  }

  /** What a correct copy must reproduce: every path with its kind, mode, owner, and (not for directories) size, content and mtime. */
  function tree(d: string): string[] {
    const out: string[] = [];
    const walk = (p: string, rel: string) => {
      for (const e of readdirSync(p).sort()) {
        const full = join(p, e);
        const r = rel ? `${rel}/${e}` : e;
        const st = lstatSync(full);
        const mode = (st.mode & 0o7777).toString(8);
        if (st.isDirectory()) {
          out.push(`d ${r} ${mode}`);
          walk(full, r);
        } else if (st.isSymbolicLink()) out.push(`l ${r} -> ${readlinkSync(full)}`);
        else out.push(`f ${r} ${mode} ${st.size} ${Math.floor(st.mtimeMs / 1000)} ${readFileSync(full).toString("base64")}`);
      }
    };
    walk(d, "");
    return out;
  }

  /** Files older than the pre-copy's listing by more than a second (a change in the listing's own second is sent again by design). */
  const settle = () => spawnSync("sleep", ["2"]);

  function seed(d: string) {
    mkdirSync(join(d, "uploads", "2026"), { recursive: true });
    mkdirSync(join(d, "cache", "deep"), { recursive: true });
    mkdirSync(join(d, "becomes-file"), { recursive: true });
    writeFileSync(join(d, "becomes-file", "inner"), "x");
    writeFileSync(join(d, "uploads", "2026", "a.jpg"), "image-a");
    writeFileSync(join(d, "uploads", "2026", "b.jpg"), "image-b");
    writeFileSync(join(d, "cache", "deep", "c.bin"), "cache");
    writeFileSync(join(d, "keep.txt"), "unchanged");
    writeFileSync(join(d, "edit.txt"), "1234567890");
    writeFileSync(join(d, "name with space"), "spaces");
    symlinkSync("keep.txt", join(d, "link"));
    for (let i = 0; i < 40; i++) writeFileSync(join(d, `bulk-${i}.dat`), `bulk ${i} `.repeat(50));
  }

  /** pre-copy pack -> carry -> full apply on the target (the app still runs: the stream's own entry count is what the target checks). */
  function precopy(l: ReturnType<typeof lab>) {
    const p = l.src.run(buildMovePrecopyPackScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, partBytes: 4096 }));
    expect(p.code).toBe(0);
    const packed = parseMovePacked(p.out)!;
    expect(packed).not.toBeNull();
    const parts = carry(l);
    const a = l.dst.run(buildMoveApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, restoreId: `${MOVE_ID}_0_pre`, expectedEntries: packed.entries, parts }));
    expect(a.out).toContain("TUGRA_VX_APPLY_OK");
    expect(parseMoveApplyOk(a.out)).toBe(packed.entries);
  }

  function delta(l: ReturnType<typeof lab>) {
    const d = l.src.run(buildMoveDeltaPackScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, partBytes: 4096 }));
    const packed = parseMoveDeltaPacked(d.out);
    return { d, packed };
  }

  it("after the stop only what changed travels, the deleted and retyped paths are gone, and the target proves equal to the stopped source", () => {
    const l = lab();
    seed(l.src.vol);
    settle();
    precopy(l);
    expect(tree(l.dst.vol)).toEqual(tree(l.src.vol));
    // the app keeps writing after the pre-copy: an edit of the SAME size with the mtime put back, a new file in a new directory, a deletion, a deleted
    // directory with content, a directory that becomes a file, a mode change, a new symlink target
    writeFileSync(join(l.src.vol, "edit.txt"), "abcdefghij");
    utimesSync(join(l.src.vol, "edit.txt"), new Date(lstatSync(join(l.src.vol, "keep.txt")).mtimeMs), new Date(lstatSync(join(l.src.vol, "keep.txt")).mtimeMs));
    mkdirSync(join(l.src.vol, "uploads", "2027"));
    writeFileSync(join(l.src.vol, "uploads", "2027", "new.jpg"), "image-new");
    rmSync(join(l.src.vol, "uploads", "2026", "b.jpg"));
    rmSync(join(l.src.vol, "cache"), { recursive: true });
    rmSync(join(l.src.vol, "becomes-file"), { recursive: true });
    writeFileSync(join(l.src.vol, "becomes-file"), "now a file");
    chmodSync(join(l.src.vol, "keep.txt"), 0o600);
    rmSync(join(l.src.vol, "link"));
    symlinkSync("edit.txt", join(l.src.vol, "link"));

    const { d, packed } = delta(l);
    expect(d.code).toBe(0);
    expect(packed).not.toBeNull();
    // the 40 bulk files never changed: what travels is a small part of the volume
    expect(packed!.changed).toBeLessThan(20);
    expect(packed!.deleted).toBeGreaterThanOrEqual(3); // b.jpg, cache (with its content), becomes-file (directory -> file)
    const parts = carry(l);
    const a = l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts, verify: packed!.verify }));
    expect(a.code).toBe(0);
    expect(parseMoveDeltaApplied(a.out)).toBe(packed!.entries);
    expect(tree(l.dst.vol)).toEqual(tree(l.src.vol));
  });

  it("a write in the same second as the pre-copy's listing (its line looks unchanged at whole seconds) is still sent", () => {
    const l = lab();
    seed(l.src.vol);
    precopy(l);
    writeFileSync(join(l.src.vol, "keep.txt"), "UNCHANGED");
    // make the listing line of keep.txt identical to its line now: the write happened in the listing's own second
    const list = join(l.src.staging, MOVE_ID, "list.0");
    const now = spawnSync("stat", ["-c", "%F|%s|%Y|%Z|%i|%a|%u:%g", join(l.src.vol, "keep.txt")], { encoding: "utf8" }).stdout.trim();
    writeFileSync(list, readFileSync(list, "utf8").split("\n").map((line) => (line.endsWith("|./keep.txt") ? `${now}|./keep.txt` : line)).join("\n"));
    writeFileSync(`${list}.t`, `${now.split("|")[3]}\n`);
    const { packed } = delta(l);
    const parts = carry(l);
    const a = l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts, verify: packed!.verify }));
    expect(a.code).toBe(0);
    expect(readFileSync(join(l.dst.vol, "keep.txt"), "utf8")).toBe("UNCHANGED");
  });

  it("a target that does not end up equal to the source is refused (69), never accepted: the caller copies in full", () => {
    const l = lab();
    seed(l.src.vol);
    precopy(l);
    writeFileSync(join(l.dst.vol, "only-on-target"), "stray"); // something the delta knows nothing about
    const { packed } = delta(l);
    const parts = carry(l);
    const a = l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts, verify: packed!.verify }));
    expect(a.code).toBe(69);
    expect(a.out).toContain("does not match the source");
  });

  it("parts that do not match the manifest are refused before the volume is touched (72)", () => {
    const l = lab();
    seed(l.src.vol);
    precopy(l);
    writeFileSync(join(l.src.vol, "edit.txt"), "changed!!!");
    const { packed } = delta(l);
    const parts = carry(l);
    const before = tree(l.dst.vol);
    const a = l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts: parts.map((p) => ({ ...p, sha256: "0".repeat(64) })), verify: packed!.verify }));
    expect(a.code).toBe(72);
    expect(tree(l.dst.vol)).toEqual(before);
  });

  it("bytes that differ under identical metadata (a write through a memory map leaves no new timestamp) fail the proof (69): content is compared", () => {
    const l = lab();
    seed(l.src.vol);
    settle();
    precopy(l);
    const f = join(l.dst.vol, "keep.txt");
    const st = lstatSync(f);
    writeFileSync(f, "UNCHANGEd"); // same size as "unchanged"
    utimesSync(f, st.atime, st.mtime);
    const { packed } = delta(l);
    const a = l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts: carry(l), verify: packed!.verify }));
    expect(a.code).toBe(69);
  });

  it("a symlink's target and the volume root's mode are part of the proof", () => {
    const l = lab();
    seed(l.src.vol);
    settle();
    precopy(l);
    rmSync(join(l.dst.vol, "link"));
    symlinkSync("edit.txt", join(l.dst.vol, "link")); // same kind, same name, another target
    const { packed } = delta(l);
    expect(l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts: carry(l), verify: packed!.verify })).code).toBe(69);

    const m = lab();
    seed(m.src.vol);
    settle();
    precopy(m);
    chmodSync(m.src.vol, 0o700); // only the root changed
    const d2 = delta(m);
    const r = m.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts: carry(m), verify: d2.packed!.verify }));
    expect(r.code).toBe(69); // the delta does not carry the root: the proof refuses, and the full copy runs
  });

  it("a symlink target that differs only by a trailing newline, and a hard link turned into two files, fail the proof", () => {
    const l = lab();
    seed(l.src.vol);
    spawnSync("ln", [join(l.src.vol, "keep.txt"), join(l.src.vol, "hard.txt")]);
    settle();
    precopy(l);
    rmSync(join(l.dst.vol, "link"));
    symlinkSync("keep.txt\n", join(l.dst.vol, "link"));
    const { packed } = delta(l);
    expect(l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts: carry(l), verify: packed!.verify })).code).toBe(69);

    const m = lab();
    seed(m.src.vol);
    spawnSync("ln", [join(m.src.vol, "keep.txt"), join(m.src.vol, "hard.txt")]);
    settle();
    precopy(m);
    // on the target the pair became two independent files with the same bytes
    const t = join(m.dst.vol, "hard.txt");
    const st = lstatSync(t);
    rmSync(t);
    writeFileSync(t, readFileSync(join(m.dst.vol, "keep.txt")));
    chmodSync(t, st.mode & 0o7777);
    utimesSync(t, st.atime, st.mtime);
    const d2 = delta(m);
    expect(m.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts: carry(m), verify: d2.packed!.verify })).code).toBe(69);
  });

  it("a delta that names a path outside the volume is refused (72) before the volume is touched, however long its list is", () => {
    const l = lab();
    seed(l.src.vol);
    precopy(l);
    const { packed } = delta(l);
    carry(l);
    // 1000 names of 200 characters: far more than a pipe holds, and the very first one already leaves the volume
    const forged = join(root, "forged");
    mkdirSync(join(forged, "in"), { recursive: true });
    for (let i = 0; i < 1000; i++) writeFileSync(join(forged, "in", `${String(i).padStart(4, "0")}${"x".repeat(196)}`), "");
    writeFileSync(join(forged, "deleted"), "");
    const to = join(l.dst.staging, MOVE_ID, "0");
    const part = readdirSync(to).filter((f) => f.startsWith("p.")).sort()[0];
    const made = spawnSync("bash", ["-c", `set -e -o pipefail; tar -C "$1/in" -cPf "$1/data.tar" --transform 's|^[.]/|../|' . ; tar -C "$1" -cf - data.tar deleted | gzip > "$2"`, "sh", forged, join(to, part)], { encoding: "utf8" });
    expect(made.status).toBe(0);
    const bytes = readFileSync(join(to, part));
    const before = tree(l.dst.vol);
    const a = l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts: [{ size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }], verify: packed!.verify }));
    expect(a.out).toContain("unsafe delta entry");
    expect(a.code).toBe(72);
    expect(tree(l.dst.vol)).toEqual(before);
  });

  it("a path whose parent is a symlink on the target is never touched: refused (72) before anything changes", () => {
    const l = lab();
    seed(l.src.vol);
    settle();
    precopy(l);
    writeFileSync(join(l.src.vol, "uploads", "2026", "a.jpg"), "image-A2");
    // on the target the parent directory became a symlink pointing elsewhere in the volume
    rmSync(join(l.dst.vol, "uploads", "2026"), { recursive: true });
    mkdirSync(join(l.dst.vol, "elsewhere"));
    writeFileSync(join(l.dst.vol, "elsewhere", "a.jpg"), "must stay");
    symlinkSync("../elsewhere", join(l.dst.vol, "uploads", "2026"));
    const { packed } = delta(l);
    const a = l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts: carry(l), verify: packed!.verify }));
    expect(a.code).toBe(72);
    expect(readFileSync(join(l.dst.vol, "elsewhere", "a.jpg"), "utf8")).toBe("must stay");
  });

  it("an EMPTY volume at the pre-copy: everything written after it travels in the delta (an empty old listing is no reason to skip)", () => {
    const l = lab();
    settle();
    precopy(l);
    seed(l.src.vol);
    const { d, packed } = delta(l);
    expect(d.code).toBe(0);
    expect(packed!.changed).toBeGreaterThan(40);
    const a = l.dst.run(buildMoveDeltaApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, parts: carry(l), verify: packed!.verify }));
    expect(a.code).toBe(0);
    expect(tree(l.dst.vol)).toEqual(tree(l.src.vol));
  });

  it("no pre-copy listing, or a name with a newline: no delta (75), the caller copies in full", () => {
    const l = lab();
    seed(l.src.vol);
    expect(delta(l).d.code).toBe(75);
    writeFileSync(join(l.src.vol, "bad\nname"), "x");
    expect(l.src.run(buildMovePrecopyPackScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, partBytes: 4096 })).code).toBe(75);
    expect(existsSync(join(l.src.staging, MOVE_ID, "list.0"))).toBe(false);
  });
});
