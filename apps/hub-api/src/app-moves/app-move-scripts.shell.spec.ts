import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MOVE_STAGING_ROOT,
  buildMoveApplyScript,
  buildMoveArchivePurgeScript,
  buildMoveCleanupScript,
  buildMovePackScript,
  buildMovePartStatScript,
  buildMovePrepareScript,
  buildMoveRecvScript,
  buildMoveSnapshotReleaseScript,
  buildMoveSendScript,
  buildMoveSourcePartDropScript,
  hasMarker,
  parseMoveApplyOk,
  parseMovePacked,
  parseMovePart,
  parseMovePrepare,
  parseMoveVolResults,
} from "./app-move-scripts";
import { mintRelayPath, newRelayId } from "./volume-relay-sig";

/**
 * "Shell lab": the REAL hub-built scripts executed by bash against stubbed docker/curl/stat/sha256sum, one directory
 * tree per simulated host. There is no docker in CI, so this is what proves the glue: part splitting, the pack ->
 * stat -> send/recv -> apply chain, the size/sha/entry checks, the restore exit-code contract (72/71/70/68) and the
 * label-guarded cleanup. The staging root is the only thing rewritten (to a temp dir per host).
 */
const MOVE_ID = "ckmoveabcdefghijklmnopqrs";
const VOL = "tugra_appv_capp_data";

const DOCKER = `#!/bin/bash
V="$VOLROOT"; mkdir -p "$V"
cmd="$1"; shift
case "$cmd" in
  image|pull) exit 0 ;;
  volume)
    sub="$1"; shift
    case "$sub" in
      inspect)
        fmt=""; if [ "$1" = "-f" ]; then fmt="$2"; shift 2; fi
        name="$1"; [ -d "$V/$name" ] || exit 1
        case "$fmt" in
          *Labels*) key=$(echo "$fmt" | sed -n 's/.*Labels "\\([^"]*\\)".*/\\1/p'); [ -f "$V/$name.labels/$key" ] && cat "$V/$name.labels/$key"; echo; exit 0 ;;
          *Mountpoint*) echo "$V/$name"; exit 0 ;;
        esac
        exit 0 ;;
      create)
        labels=(); while [ "$1" = "--label" ]; do labels+=("$2"); shift 2; done
        name="$1"; mkdir -p "$V/$name" "$V/$name.labels"
        for l in "\${labels[@]}"; do printf '%s' "\${l#*=}" > "$V/$name.labels/\${l%%=*}"; done
        echo "$name"; exit 0 ;;
      rm) name="$1"; [ -d "$V/$name" ] || exit 1; [ -f "$V/$name.inuse" ] && exit 1; rm -rf "$V/$name" "$V/$name.labels"; exit 0 ;;
    esac ;;
  ps)
    # docker ps -aq --filter label=K=V : the helper containers still known to the daemon (a file per container under .ctr, holding its labels)
    [ -n "$PS_FAIL" ] && exit 1
    want=""; while [ $# -gt 0 ]; do case "$1" in --filter) want="\${2#label=}"; shift 2 ;; *) shift ;; esac; done
    mkdir -p "$V/.ctr"; for c in "$V/.ctr"/*; do [ -f "$c" ] || continue; grep -qxF "$want" "$c" && basename "$c"; done; exit 0 ;;
  rm)
    [ "$1" = "-f" ] && shift
    for c in "$@"; do echo "rm $c" >> "$V/.runs"; done
    [ -n "$STUCK_HELPER" ] && exit 1
    for c in "$@"; do rm -f "$V/.ctr/$c"; done; exit 0 ;;
  run)
    mounts=(); rlabels=""
    while [ $# -gt 0 ]; do case "$1" in --rm|-i|--pull=never) shift ;; -v) mounts+=("$2"); shift 2 ;; --label) rlabels="$rlabels $2"; shift 2 ;; *) break ;; esac; done
    echo "run labels=[$rlabels ]" >> "$V/.runs"
    shift
    out=()
    for a in "$@"; do
      for m in "\${mounts[@]}"; do name="\${m%%:*}"; rest="\${m#*:}"; cpath="\${rest%%:*}"; a="\${a//$cpath/$V/$name}"; done
      out+=("$a")
    done
    flat="\${out[*]}"
    if [ -n "$FAIL_COUNT" ] && [[ "$flat" == *"wc -l"* ]]; then exit 1; fi
    if [ -n "$FAIL_EXTRACT" ] && [[ "$flat" == *"tar -xf -"* ]]; then cat >/dev/null; exit 1; fi
    if [ -n "$FAIL_RESTORE" ] && [[ "$flat" == *"-delete"* && "$flat" == *"cp -a"* ]]; then exit 1; fi
    exec "\${out[@]}" ;;
esac
exit 1
`;
const CURL = `#!/bin/bash
file=""; out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -T) file="$2"; shift 2 ;; -o) out="$2"; shift 2 ;; -K) url=$(sed -n 's/^url = "\\(.*\\)"$/\\1/p' "$2"); shift 2 ;; --max-time|-X|-H) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done
id=$(echo "$url" | sed -n 's#.*/agent-vx/t/\\([A-Za-z0-9_-]*\\)?.*#\\1#p')
[ -n "$id" ] || { echo "curl: (3) URL rejected" >&2; exit 3; }
[ -n "$RELAY_DOWN" ] && { echo "curl: (7) Failed to connect" >&2; exit 7; }
case "$url" in "$TUGRA_HUB_ORIGIN"/*) ;; *) echo "curl: wrong origin" >&2; exit 6 ;; esac
if [ -n "$file" ]; then cp "$file" "$RELAY/$id"; exit 0; fi
[ -f "$RELAY/$id" ] || exit 22
cp "$RELAY/$id" "$out"
[ -n "$RELAY_TAMPER" ] && printf 'X' | dd of="$out" bs=1 seek=3 conv=notrunc 2>/dev/null
if [ -n "$RELAY_TRUNC" ]; then n=$(wc -c < "$out"); head -c $((n-1)) "$out" > "$out.t" && mv "$out.t" "$out"; fi
exit 0
`;
const STAT = `#!/bin/bash
# only the GNU forms the scripts use
case "$2" in %s) wc -c < "$3" | tr -d ' ' ;; %d) echo 7 ;; *) exit 1 ;; esac
`;
// flock(1) on an inherited fd, via the kernel's own flock(2) (python's fcntl): the lock belongs to the open file description, so - exactly as
// with util-linux - it outlives this helper and is held for as long as the calling shell (and any command it started) keeps the fd open
const FLOCK = `#!/bin/bash
mode=LOCK_EX; nb=""
while [ $# -gt 1 ]; do case "$1" in -n) nb=1; shift ;; -s) mode=LOCK_SH; shift ;; -x) mode=LOCK_EX; shift ;; *) break ;; esac; done
[ -n "$nb" ] || exit 2
exec python3 -c "import fcntl,sys
try: fcntl.flock(int(sys.argv[1]), fcntl.$mode | fcntl.LOCK_NB)
except OSError: sys.exit(1)" "$1"
`;
// cp that fails when asked to (the volume runs out of space while a snapshot is put back), but never for the snapshot being made
const CP = `#!/bin/bash
if [ -n "$FAIL_CP" ]; then last="\${@: -1}"; case "$last" in *tugra_restore_rb_*) ;; *) echo "cp: error writing: No space left on device" >&2; exit 1 ;; esac; fi
for c in /bin/cp /usr/bin/cp; do [ -x "$c" ] && exec "$c" "$@"; done
`;
// GNU sha256sum where it exists (Linux CI), else the macOS shasum with the same output format
const SHA = `#!/bin/bash
real() { for c in /usr/bin/sha256sum /usr/local/bin/sha256sum /opt/homebrew/bin/sha256sum; do [ -x "$c" ] && { "$c" "$@"; return; }; done; shasum -a 256 "$@"; }
out=$(real "$@"); rc=$?
# a LATE publisher: once the named part has been hashed, another attempt replaces that canonical name with a new file
if [ -n "$SWAP_CANON" ]; then case "\${@: -1}" in */p.00001) printf 'late publisher bytes' > "$SWAP_CANON.late" && mv "$SWAP_CANON.late" "$SWAP_CANON" ;; esac; fi
echo "$out"; exit $rc
`;

describe("move scripts executed in a simulated two-host lab", () => {
  let root: string;
  let bin: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "tugra-lab-"));
    bin = join(root, "bin");
    mkdirSync(bin);
    for (const [n, body] of [["docker", DOCKER], ["curl", CURL], ["stat", STAT], ["sha256sum", SHA], ["flock", FLOCK], ["cp", CP]] as const) {
      writeFileSync(join(bin, n), body);
      chmodSync(join(bin, n), 0o755);
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  let side = 0;
  /** A fresh pair of hosts + a shared relay dir. */
  function lab() {
    const dir = join(root, `lab${side++}`);
    const relay = join(dir, "relay");
    mkdirSync(relay, { recursive: true });
    const host = (name: string) => {
      const base = join(dir, name);
      mkdirSync(join(base, "vols"), { recursive: true });
      mkdirSync(join(base, "app-moves"), { recursive: true });
      return {
        base,
        vols: join(base, "vols"),
        staging: join(base, "app-moves"),
        run(script: string, env: Record<string, string> = {}): { code: number; out: string } {
          const text = script.replaceAll(MOVE_STAGING_ROOT, join(base, "app-moves"));
          const r = spawnSync("bash", ["-c", text], {
            encoding: "utf8",
            env: { PATH: `${bin}:${process.env.PATH}`, VOLROOT: join(base, "vols"), RELAY: relay, TUGRA_HUB_ORIGIN: "http://hub.test", ...env },
          });
          return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
        },
      };
    };
    // host dir names must not contain the container mount points (/src /dst /data) the docker stub rewrites
    return { src: host("hostA"), dst: host("hostB"), relay };
  }

  const relayPath = () => mintRelayPath("lab-secret-0123456789", { id: newRelayId(), role: "src", serverId: "s1", moveId: MOVE_ID, volIdx: 0, part: 0, size: 1, sha256: "a".repeat(64) }, Math.floor(Date.now() / 1000) + 300);
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

  function seedSource(h: { vols: string }, name = VOL) {
    const d = join(h.vols, name);
    mkdirSync(join(d, "sub", "deep"), { recursive: true });
    writeFileSync(join(d, "random.bin"), randomBytes(6000)); // incompressible: forces several 1 KiB parts
    writeFileSync(join(d, ".hidden"), "dotfile\n");
    writeFileSync(join(d, "sub", "deep", "note.txt"), "hello\n");
    symlinkSync("random.bin", join(d, "link"));
    return d;
  }
  const tree = (d: string): string[] => {
    const out: string[] = [];
    const walk = (p: string, rel: string) => {
      for (const e of readdirSync(p, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        out.push(e.isDirectory() ? `${r}/` : e.isSymbolicLink() ? `${r}@` : `${r}:${sha(readFileSync(join(p, e.name)))}`);
        if (e.isDirectory()) walk(join(p, e.name), r);
      }
    };
    walk(d, "");
    return out.sort();
  };

  /** pack on src, then per part: stat -> send -> recv -> drop; returns what the hub would record. */
  function transfer(l: ReturnType<typeof lab>, opts: { recvEnv?: Record<string, string>; sendEnv?: Record<string, string>; partBytes?: number } = {}) {
    const pack = l.src.run(buildMovePackScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, partBytes: opts.partBytes ?? 1024 }));
    expect(pack.code).toBe(0);
    const packed = parseMovePacked(pack.out)!;
    expect(packed).not.toBeNull();
    const results: { part: number; send: number; recv: number }[] = [];
    for (let p = 0; p < packed.parts; p++) {
      const stat = l.src.run(buildMovePartStatScript(MOVE_ID, 0, p));
      expect(stat.code).toBe(0);
      const info = parseMovePart(stat.out)!;
      const path = relayPath();
      const send = l.src.run(buildMoveSendScript({ moveId: MOVE_ID, idx: 0, part: p, path }), opts.sendEnv);
      const recv = l.dst.run(buildMoveRecvScript({ moveId: MOVE_ID, idx: 0, part: p, path, size: info.size, sha256: info.sha256 }), opts.recvEnv);
      results.push({ part: p, send: send.code, recv: recv.code });
      if (send.code === 0 && recv.code === 0) expect(l.src.run(buildMoveSourcePartDropScript(MOVE_ID, 0, p)).code).toBe(0);
    }
    return { packed, results };
  }

  it("prepare creates the staging dir and labelled volumes, reports 1/0 per volume, and never recreates an existing one", () => {
    const l = lab();
    const script = buildMovePrepareScript(MOVE_ID, [{ dockerName: VOL }, { dockerName: "tugra_capp_dbdata", compose: { project: "tugra_capp", key: "dbdata" } }]);
    const r = l.dst.run(script);
    expect(r.code).toBe(0);
    expect(parseMovePrepare(r.out, [VOL, "tugra_capp_dbdata"])).toEqual({ [VOL]: true, tugra_capp_dbdata: true });
    expect(existsSync(join(l.dst.staging, MOVE_ID))).toBe(true);
    expect(readFileSync(join(l.dst.vols, `${VOL}.labels`, "tugra.move"), "utf8")).toBe(MOVE_ID);
    expect(readFileSync(join(l.dst.vols, "tugra_capp_dbdata.labels", "com.docker.compose.project"), "utf8")).toBe("tugra_capp");
    expect(readFileSync(join(l.dst.vols, "tugra_capp_dbdata.labels", "com.docker.compose.volume"), "utf8")).toBe("dbdata");
    expect(existsSync(join(l.dst.vols, `${VOL}.labels`, "com.docker.compose.project"))).toBe(false); // plain app volume: only our label
    const again = l.dst.run(script);
    expect(parseMovePrepare(again.out, [VOL, "tugra_capp_dbdata"])).toEqual({ [VOL]: false, tugra_capp_dbdata: false });
  });

  it("happy path: pack -> per-part stat/send/recv/drop -> apply reproduces the volume byte for byte (several parts, dotfiles, symlinks)", () => {
    const l = lab();
    const srcVol = seedSource(l.src);
    expect(l.dst.run(buildMovePrepareScript(MOVE_ID, [{ dockerName: VOL }])).code).toBe(0);
    const { packed, results } = transfer(l);
    expect(packed.parts).toBeGreaterThan(3);
    expect(results.every((r) => r.send === 0 && r.recv === 0)).toBe(true);
    // the source parts were dropped progressively; only the checksum file is left
    expect(readdirSync(join(l.src.staging, MOVE_ID, "0")).filter((f) => f.startsWith("p."))).toEqual([]);
    const apply = l.dst.run(buildMoveApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, restoreId: `${MOVE_ID}_0`, expectedEntries: packed.entries }));
    expect(apply.code).toBe(0);
    expect(parseMoveApplyOk(apply.out)).toBe(packed.entries);
    expect(hasMarker(apply.out, "TUGRA_RESTORE_OK")).toBe(true);
    expect(tree(join(l.dst.vols, VOL))).toEqual(tree(srcVol));
    expect(existsSync(join(l.dst.staging, MOVE_ID, "0"))).toBe(false); // staging removed after a successful apply
    expect(existsSync(join(l.dst.vols, `tugra_restore_rb_${MOVE_ID}_0`))).toBe(false); // snapshot volume removed on success
    expect(packed.entries).toBe(6); // random.bin .hidden link sub sub/deep sub/deep/note.txt
  });

  it("an empty volume packs to a valid single part and applies cleanly", () => {
    const l = lab();
    mkdirSync(join(l.src.vols, VOL), { recursive: true });
    l.dst.run(buildMovePrepareScript(MOVE_ID, [{ dockerName: VOL }]));
    const { packed } = transfer(l, { partBytes: 1_000_000 });
    expect(packed).toEqual({ parts: 1, entries: 0 });
    expect(l.dst.run(buildMoveApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, restoreId: "r", expectedEntries: 0 })).code).toBe(0);
  });

  it("receive verifies exact length (65) and sha256 (66); a flipped byte or a short part never lands in place", () => {
    for (const [env, code] of [[{ RELAY_TAMPER: "1" }, 66], [{ RELAY_TRUNC: "1" }, 65]] as const) {
      const l = lab();
      seedSource(l.src);
      const { results } = transfer(l, { recvEnv: env });
      expect(results[0].recv).toBe(code);
      expect(existsSync(join(l.dst.staging, MOVE_ID, "0", "p.00000"))).toBe(false); // not moved into place
      expect(existsSync(join(l.dst.staging, MOVE_ID, "0", "p.00000.tmp"))).toBe(false); // the temp copy is removed too
    }
  });

  it("send/recv fail with 64 when the agent did not export TUGRA_HUB_ORIGIN, and a relay outage is a plain failure", () => {
    const l = lab();
    seedSource(l.src);
    expect(l.src.run(buildMovePackScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, partBytes: 1024 })).code).toBe(0);
    const path = relayPath();
    const noOrigin = { TUGRA_HUB_ORIGIN: "" };
    expect(l.src.run(buildMoveSendScript({ moveId: MOVE_ID, idx: 0, part: 0, path }), noOrigin).code).toBe(64);
    expect(l.dst.run(buildMoveRecvScript({ moveId: MOVE_ID, idx: 0, part: 0, path, size: 1, sha256: "a".repeat(64) }), noOrigin).code).toBe(64);
    expect(l.src.run(buildMoveSendScript({ moveId: MOVE_ID, idx: 0, part: 0, path }), { RELAY_DOWN: "1" }).code).toBe(7);
    // sending a part that does not exist fails before curl
    expect(l.src.run(buildMoveSendScript({ moveId: MOVE_ID, idx: 0, part: 99, path })).code).not.toBe(0);
  });

  it("part stat fails (66) for a missing part", () => {
    const l = lab();
    seedSource(l.src);
    l.src.run(buildMovePackScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, partBytes: 1024 }));
    expect(l.src.run(buildMovePartStatScript(MOVE_ID, 0, 500)).code).toBe(66);
  });

  describe("apply failure contract", () => {
    function readyForApply() {
      const l = lab();
      seedSource(l.src);
      const dstVol = join(l.dst.vols, VOL);
      mkdirSync(dstVol, { recursive: true });
      writeFileSync(join(dstVol, "precious.txt"), "archive data that must survive a failed apply");
      const { packed } = transfer(l);
      const apply = (env: Record<string, string> = {}, entries = packed.entries) =>
        l.dst.run(buildMoveApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, restoreId: `${MOVE_ID}_0`, expectedEntries: entries }), env);
      return { l, dstVol, packed, apply };
    }

    it("a corrupt/truncated part aborts BEFORE the wipe (72) and the live data is intact", () => {
      const { l, dstVol, apply } = readyForApply();
      const part = join(l.dst.staging, MOVE_ID, "0", "p.00001");
      writeFileSync(part, Buffer.from("this is not gzip data at all"));
      const r = apply();
      expect(r.code).toBe(72);
      expect(readFileSync(join(dstVol, "precious.txt"), "utf8")).toContain("must survive");
      expect(existsSync(join(l.dst.vols, `tugra_restore_rb_${MOVE_ID}_0`))).toBe(false); // nothing to clean: aborted before the snapshot
    });

    it("an extract failure rolls back from the snapshot (71) and the old data is restored", () => {
      const { dstVol, apply } = readyForApply();
      const r = apply({ FAIL_EXTRACT: "1" });
      expect(r.code).toBe(71);
      expect(r.out).toContain("TUGRA_RESTORE_FAILED_ROLLED_BACK");
      expect(readFileSync(join(dstVol, "precious.txt"), "utf8")).toContain("must survive");
    });

    it("extract AND rollback failing is 70: the snapshot volume is kept for manual recovery", () => {
      const { l, apply } = readyForApply();
      const r = apply({ FAIL_EXTRACT: "1", FAIL_RESTORE: "1" });
      expect(r.code).toBe(70);
      expect(r.out).toContain(`TUGRA_RESTORE_RECOVERY_REQUIRED rollback=tugra_restore_rb_${MOVE_ID}_0`);
      expect(existsSync(join(l.dst.vols, `tugra_restore_rb_${MOVE_ID}_0`))).toBe(true);
    });

    it("an entry count that differs from the packed one is 68", () => {
      const { apply, packed } = readyForApply();
      const r = apply({}, packed.entries + 1);
      expect(r.code).toBe(68);
      expect(r.out).toContain("entry count mismatch");
    });
  });

  describe("cleanup is label-guarded", () => {
    it("removes the staging dir and ONLY volumes labelled for this move; foreign/unlabelled ones are skipped, in-use ones kept, missing ones absent", () => {
      const l = lab();
      l.dst.run(buildMovePrepareScript(MOVE_ID, [{ dockerName: VOL }, { dockerName: "tugra_appv_capp_inuse" }]));
      writeFileSync(join(l.dst.vols, "tugra_appv_capp_inuse.inuse"), "");
      mkdirSync(join(l.dst.vols, "tugra_appv_capp_foreign", ), { recursive: true }); // no labels at all
      mkdirSync(join(l.dst.vols, "tugra_appv_capp_other.labels"), { recursive: true });
      mkdirSync(join(l.dst.vols, "tugra_appv_capp_other"), { recursive: true });
      writeFileSync(join(l.dst.vols, "tugra_appv_capp_other.labels", "tugra.move"), "ckanothermoveabcdefghijk");
      const rbName = `tugra_restore_rb_${MOVE_ID}_0`;
      mkdirSync(join(l.dst.vols, rbName), { recursive: true });
      mkdirSync(join(l.dst.vols, `${rbName}.labels`), { recursive: true });
      writeFileSync(join(l.dst.vols, `${rbName}.labels`, "tugra.restore-rb"), `${MOVE_ID}_0`);
      const names = [VOL, "tugra_appv_capp_inuse", "tugra_appv_capp_foreign", "tugra_appv_capp_other", "tugra_appv_capp_gone"];
      const r = l.dst.run(buildMoveCleanupScript(MOVE_ID, { removeVolumes: names, removeRollbackFor: [`${MOVE_ID}_0`] }));
      expect(r.code).toBe(0);
      expect(existsSync(join(l.dst.staging, MOVE_ID))).toBe(false);
      expect(existsSync(join(l.dst.vols, VOL))).toBe(false); // ours: removed
      expect(existsSync(join(l.dst.vols, "tugra_appv_capp_inuse"))).toBe(true); // docker refused: kept
      expect(existsSync(join(l.dst.vols, "tugra_appv_capp_foreign"))).toBe(true); // unlabelled: never touched
      expect(existsSync(join(l.dst.vols, "tugra_appv_capp_other"))).toBe(true); // another move's label: never touched
      expect(existsSync(join(l.dst.vols, rbName))).toBe(false); // the rollback snapshot of this apply: removed
      const parsed = parseMoveVolResults(r.out, [...names, rbName]);
      expect(parsed.complete).toBe(true);
      expect(parsed.leftover).toEqual(["tugra_appv_capp_inuse"]);
    });

    it("parseMoveVolResults: a missing end marker or a missing volume result is NOT complete/clean", () => {
      expect(parseMoveVolResults("TUGRA_VX_VOL a removed\n", ["a"])).toEqual({ complete: false, leftover: [] });
      expect(parseMoveVolResults("TUGRA_VX_VOL a removed\nTUGRA_VX_CLEANUP_DONE\n", ["a", "b"])).toEqual({ complete: true, leftover: ["b"] });
      expect(parseMoveVolResults("TUGRA_VX_VOL a kept\nTUGRA_VX_CLEANUP_DONE\n", ["a"]).leftover).toEqual(["a"]);
    });

    it("archive purge removes the listed volumes, keeps an in-use one, reports absent ones", () => {
      const l = lab();
      seedSource(l.src);
      mkdirSync(join(l.src.vols, "tugra_appv_capp_busy"), { recursive: true });
      writeFileSync(join(l.src.vols, "tugra_appv_capp_busy.inuse"), "");
      const r = l.src.run(buildMoveArchivePurgeScript([VOL, "tugra_appv_capp_busy", "tugra_appv_capp_none"]));
      expect(r.code).toBe(0);
      expect(existsSync(join(l.src.vols, VOL))).toBe(false);
      expect(existsSync(join(l.src.vols, "tugra_appv_capp_busy"))).toBe(true);
      expect(parseMoveVolResults(r.out, [VOL, "tugra_appv_capp_busy", "tugra_appv_capp_none"]).leftover).toEqual(["tugra_appv_capp_busy"]);
    });
  });

  it("source data is never modified by pack (the volume mounts read-only in the real command)", () => {
    const l = lab();
    const srcVol = seedSource(l.src);
    const before = tree(srcVol);
    l.src.run(buildMovePackScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, partBytes: 1024 }));
    expect(tree(srcVol)).toEqual(before);
    expect(buildMovePackScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, partBytes: 1024 })).toContain(`-v '${VOL}':/data:ro`);
  });

  describe("a held snapshot and a verified manifest (findings 2 and 5)", () => {
    const RB = `tugra_restore_rb_${MOVE_ID}_0`;
    /** A target volume holding an archive of an earlier move, a transferred pack, and the manifest the hub would hold. */
    function held() {
      const l = lab();
      seedSource(l.src);
      const dstVol = join(l.dst.vols, VOL);
      mkdirSync(dstVol, { recursive: true });
      writeFileSync(join(dstVol, "precious.txt"), "the earlier archive");
      const { packed } = transfer(l);
      const parts = Array.from({ length: packed.parts }, (_, p) => {
        const f = join(l.dst.staging, MOVE_ID, "0", `p.${String(p).padStart(5, "0")}`);
        const b = readFileSync(f);
        return { size: b.length, sha256: sha(b) };
      });
      const apply = (o: { env?: Record<string, string>; entries?: number; hold?: boolean; manifest?: boolean } = {}) =>
        l.dst.run(
          buildMoveApplyScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, restoreId: `${MOVE_ID}_0`, expectedEntries: o.entries ?? packed.entries, hold: o.hold ?? true, ...(o.manifest === false ? {} : { parts }) }),
          o.env,
        );
      return { l, dstVol, packed, parts, apply };
    }

    it("a successful apply of a held volume leaves the snapshot (the previous generation) in place, marked complete, for the caller to release", () => {
      const { l, apply, dstVol } = held();
      const r = apply();
      expect(r.code).toBe(0);
      expect(r.out).toContain(`TUGRA_VX_SNAPSHOT_HELD ${RB}`);
      expect(existsSync(join(l.dst.vols, RB))).toBe(true);
      expect(readFileSync(join(l.dst.vols, RB, "files", "precious.txt"), "utf8")).toBe("the earlier archive");
      expect(existsSync(join(dstVol, "precious.txt"))).toBe(false); // the volume now holds the new copy
      expect(existsSync(join(l.dst.vols, RB, ".tugra_snapshot_complete"))).toBe(true);
    });

    it("a count that does not match is caught while the snapshot is still held: the previous generation is put back (68), nothing is lost", () => {
      const { l, apply, dstVol, packed } = held();
      const r = apply({ entries: packed.entries + 1 });
      expect(r.code).toBe(68);
      expect(readFileSync(join(dstVol, "precious.txt"), "utf8")).toBe("the earlier archive");
      expect(existsSync(join(dstVol, ".tugra_snapshot_complete"))).toBe(false); // the marker never leaks into the volume
      expect(existsSync(join(l.dst.vols, RB))).toBe(false); // released only after a verified put-back
    });

    it("...and when that put-back fails too, the snapshot stays and the exit is 70 (manual recovery)", () => {
      const { l, apply, packed } = held();
      const r = apply({ entries: packed.entries + 1, env: { FAIL_RESTORE: "1" } });
      expect(r.code).toBe(70);
      expect(existsSync(join(l.dst.vols, RB))).toBe(true);
    });

    it("a REPLAY of the same apply (its outcome was unknown) reuses the original snapshot instead of snapshotting a half-wiped volume over it", () => {
      const { l, apply, dstVol } = held();
      expect(apply({ env: { FAIL_EXTRACT: "1", FAIL_RESTORE: "1" } }).code).toBe(70); // snapshot complete and kept
      rmSync(join(dstVol, "precious.txt")); // the wipe had (partly) happened
      const again = apply();
      expect(again.code).toBe(0);
      expect(again.out).toContain("TUGRA_VX_SNAPSHOT_REUSED");
      expect(readFileSync(join(l.dst.vols, RB, "files", "precious.txt"), "utf8")).toBe("the earlier archive"); // still the ORIGINAL
    });

    it("a replay that then fails its verification still brings the ORIGINAL back, not the wiped state it found", () => {
      const { l, apply, dstVol, packed } = held();
      expect(apply({ env: { FAIL_EXTRACT: "1", FAIL_RESTORE: "1" } }).code).toBe(70);
      rmSync(join(dstVol, "precious.txt"));
      expect(apply({ entries: packed.entries + 1 }).code).toBe(68);
      expect(readFileSync(join(dstVol, "precious.txt"), "utf8")).toBe("the earlier archive");
      expect(existsSync(join(l.dst.vols, RB))).toBe(false);
    });

    it("an apply that already took effect is RECOGNISED on replay (its staging is gone, the volume holds the new copy): nothing is wiped or extracted again", () => {
      const { l, apply, dstVol, packed } = held();
      expect(apply().code).toBe(0);
      expect(existsSync(join(l.dst.staging, MOVE_ID, `applied.${MOVE_ID}_0`))).toBe(true);
      writeFileSync(join(dstVol, "written-after.txt"), "proof that the volume is not wiped again");
      const again = apply(); // the volume now has one more entry than packed
      expect(again.code).toBe(68);
      // the count differs: reported, but the volume is left exactly as it is - never restored from the snapshot over later writes
      expect(readFileSync(join(dstVol, "written-after.txt"), "utf8")).toContain("proof");
      rmSync(join(dstVol, "written-after.txt"));
      const ok = apply();
      expect(ok.code).toBe(0);
      expect(ok.out).toContain("TUGRA_VX_ALREADY_APPLIED");
      expect(parseMoveApplyOk(ok.out)).toBe(packed.entries);
      expect(existsSync(join(l.dst.vols, RB))).toBe(true); // the held previous generation is still there
    });

    /** A helper container an earlier apply started, still known to the daemon after that apply's shell was killed at its deadline. */
    function leftoverHelper(l: ReturnType<typeof lab>, id = "oldhelper1", restoreId = `${MOVE_ID}_0`) {
      mkdirSync(join(l.dst.vols, ".ctr"), { recursive: true });
      writeFileSync(join(l.dst.vols, ".ctr", id), `tugra.vx-move=${MOVE_ID}\ntugra.vx-op=${restoreId}\n`);
      return join(l.dst.vols, ".ctr", id);
    }
    const runLog = (l: ReturnType<typeof lab>) => (existsSync(join(l.dst.vols, ".runs")) ? readFileSync(join(l.dst.vols, ".runs"), "utf8").trim().split("\n") : []);

    it("every helper a held apply starts carries the move's label, and one left running by a killed earlier apply is removed and confirmed gone BEFORE the volume is touched", () => {
      const { l, apply, dstVol } = held();
      const old = leftoverHelper(l);
      const r = apply();
      expect(r.code).toBe(0);
      expect(existsSync(old)).toBe(false);
      const log = runLog(l);
      const firstRun = log.findIndex((x) => x.startsWith("run "));
      expect(log.indexOf("rm oldhelper1")).toBeGreaterThan(-1);
      expect(log.indexOf("rm oldhelper1")).toBeLessThan(firstRun);
      for (const line of log.filter((x) => x.startsWith("run "))) {
        expect(line).toContain(`tugra.vx-move=${MOVE_ID}`);
        expect(line).toContain(`tugra.vx-op=${MOVE_ID}_0`);
      }
      expect(existsSync(join(dstVol, "precious.txt"))).toBe(false); // applied
    });

    it("a cleanup holds the move's lock for its whole run: an apply cannot start while it runs, and a cleanup cannot start while an apply holds it", () => {
      const { l, apply } = held();
      const lockFile = join(l.dst.staging, `.lock.${MOVE_ID}`);
      // a cleanup in progress: the move-wide lock held EXCLUSIVE by another process
      const flag = `${lockFile}.held`;
      const holder = spawn("bash", ["-c", `exec 7>${JSON.stringify(lockFile)}; flock -n 7 && echo locked > ${JSON.stringify(flag)} && sleep 30`], { env: { PATH: `${bin}:${process.env.PATH}` }, stdio: "ignore", detached: true });
      try {
        for (let i = 0; i < 1200 && !existsSync(flag); i++) spawnSync("sleep", ["0.05"]);
        expect(existsSync(flag)).toBe(true);
        const r = apply();
        expect(r.code).toBe(73);
        expect(readFileSync(join(l.dst.vols, VOL, "precious.txt"), "utf8")).toBe("the earlier archive");
      } finally {
        process.kill(-holder.pid!, "SIGKILL");
      }
      // an apply in progress: the lock held SHARED; the cleanup keeps everything
      const flag2 = `${lockFile}.shared`;
      const sharer = spawn("bash", ["-c", `exec 8>${JSON.stringify(lockFile)}; until flock -s -n 8; do sleep 0.05; done; echo locked > ${JSON.stringify(flag2)} && sleep 30`], { env: { PATH: `${bin}:${process.env.PATH}` }, stdio: "ignore", detached: true });
      try {
        // the killed holder keeps its lock until the kernel has torn it down, so the shared one is taken as soon as it is free
        for (let i = 0; i < 1200 && !existsSync(flag2); i++) spawnSync("sleep", ["0.05"]);
        expect(existsSync(flag2)).toBe(true);
        const c = l.dst.run(buildMoveCleanupScript(MOVE_ID, { honorApplyLock: true, removeRollbackFor: [`${MOVE_ID}_0`] }));
        expect(c.out).toContain(`TUGRA_VX_VOL tugra_restore_rb_${MOVE_ID}_0 kept`);
        expect(c.out).toContain("TUGRA_VX_CLEANUP_DONE");
      } finally {
        process.kill(-sharer.pid!, "SIGKILL");
      }
    });

    it("the move lock file is never unlinked (an unlinked lock file would let two holders on two inodes both run)", () => {
      const { l, apply } = held();
      expect(apply().code).toBe(0);
      const c = l.dst.run(buildMoveCleanupScript(MOVE_ID, { honorApplyLock: true, removeRollbackFor: [`${MOVE_ID}_0`] }));
      expect(c.out).toContain("TUGRA_VX_CLEANUP_DONE");
      expect(existsSync(join(l.dst.staging, `.lock.${MOVE_ID}`))).toBe(true);
    });

    it("an apply reaps only its OWN helpers: a live helper of another volume's apply of the same move is left alone", () => {
      const { l, apply } = held();
      const other = leftoverHelper(l, "otherapply", `${MOVE_ID}_1`);
      expect(apply().code).toBe(0);
      expect(existsSync(other)).toBe(true);
      expect(runLog(l)).not.toContain("rm otherapply");
    });

    it("a helper that cannot be stopped (or a daemon that cannot list them) makes the replay refuse as busy (73) with the volume and snapshot untouched", () => {
      for (const env of [{ STUCK_HELPER: "1" }, { PS_FAIL: "1" }] as Array<Record<string, string>>) {
        const { l, apply, dstVol } = held();
        leftoverHelper(l);
        const r = apply({ env });
        expect(r.code).toBe(73);
        expect(readFileSync(join(dstVol, "precious.txt"), "utf8")).toBe("the earlier archive");
        expect(existsSync(join(l.dst.vols, RB))).toBe(false);
        expect(runLog(l).some((x) => x.startsWith("run "))).toBe(false);
      }
    });

    it("cleanup removes nothing while a helper of this move is still alive and cannot be stopped; once it is gone the cleanup proceeds", () => {
      const { l, apply } = held();
      expect(apply().code).toBe(0);
      leftoverHelper(l);
      const cleanup = buildMoveCleanupScript(MOVE_ID, { honorApplyLock: true, removeRollbackFor: [`${MOVE_ID}_0`] });
      const stuck = l.dst.run(cleanup, { STUCK_HELPER: "1" });
      expect(stuck.out).toContain(`TUGRA_VX_VOL ${RB} kept`);
      expect(existsSync(join(l.dst.vols, RB))).toBe(true);
      const ok = l.dst.run(cleanup);
      expect(ok.out).toContain(`TUGRA_VX_VOL ${RB} removed`);
    });

    /** Holds the apply lock of `restoreId` on a host, the way a running apply does (a real flock held by another process), until released. */
    function holdLock(l: ReturnType<typeof lab>, restoreId = `${MOVE_ID}_0`) {
      const lock = join(l.dst.staging, MOVE_ID, `apply.${restoreId}.lock`);
      mkdirSync(join(l.dst.staging, MOVE_ID), { recursive: true });
      const flag = `${lock}.held`;
      const child = spawn("bash", ["-c", `exec 9>${JSON.stringify(lock)}; flock -n 9 && echo locked > ${JSON.stringify(flag)} && sleep 30`], { env: { PATH: `${bin}:${process.env.PATH}` }, stdio: "ignore", detached: true });
      const until = Date.now() + 8000;
      while (!existsSync(flag) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      expect(existsSync(flag)).toBe(true);
      return { lock, release: () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); } };
    }

    it("a replay that arrives while the earlier apply holds the kernel lock is refused (73) - even before that apply has written anything - and nothing is touched", () => {
      const { l, apply, dstVol } = held();
      const h = holdLock(l);
      try {
        const busy = apply();
        expect(busy.code).toBe(73);
        expect(busy.out).toContain("still running");
        expect(existsSync(join(l.dst.vols, RB))).toBe(false);
        expect(readFileSync(join(dstVol, "precious.txt"), "utf8")).toBe("the earlier archive");
      } finally {
        h.release();
      }
    });

    it("a lock FILE left behind by a process that is gone does not block (the kernel dropped the lock with it)", () => {
      const { l, apply } = held();
      writeFileSync(join(l.dst.staging, MOVE_ID, `apply.${MOVE_ID}_0.lock`), "stale");
      expect(apply().code).toBe(0);
    });

    it("the cleanup honours the lock: while an apply holds it, nothing is removed (staging and volumes) and every volume reads `kept`", () => {
      const { l, apply } = held();
      expect(apply().code).toBe(0);
      const h = holdLock(l);
      try {
        const r = l.dst.run(buildMoveCleanupScript(MOVE_ID, { removeVolumes: [VOL], removeRollbackFor: [`${MOVE_ID}_0`], honorApplyLock: true }));
        expect(r.code).toBe(0);
        expect(existsSync(join(l.dst.staging, MOVE_ID))).toBe(true);
        expect(existsSync(join(l.dst.vols, RB))).toBe(true);
        expect(parseMoveVolResults(r.out, [VOL, RB])).toEqual({ complete: true, leftover: [VOL, RB] });
      } finally {
        h.release();
      }
      const after = l.dst.run(buildMoveCleanupScript(MOVE_ID, { removeRollbackFor: [`${MOVE_ID}_0`], honorApplyLock: true }));
      expect(existsSync(join(l.dst.staging, MOVE_ID))).toBe(false);
      expect(parseMoveVolResults(after.out, [RB]).leftover).toEqual([]);
    });

    it("a put-back whose copy FAILS (the volume is out of space) is not masked by a clean-up that succeeds: exit 70, the snapshot is kept - the count-mismatch branch included", () => {
      const a = held();
      const r = a.apply({ entries: a.packed.entries + 1, env: { FAIL_CP: "1" } });
      expect(r.code).toBe(70);
      expect(r.out).toContain("TUGRA_RESTORE_RECOVERY_REQUIRED");
      expect(readFileSync(join(a.l.dst.vols, RB, "files", "precious.txt"), "utf8")).toBe("the earlier archive"); // the only intact copy survives
      expect(existsSync(join(a.l.dst.vols, RB, ".tugra_snapshot_complete"))).toBe(true);
      const b = held();
      const r2 = b.apply({ env: { FAIL_EXTRACT: "1", FAIL_CP: "1" } }); // the extract fails, the roll-back's copy fails too
      expect(r2.code).toBe(70);
      expect(existsSync(join(b.l.dst.vols, RB))).toBe(true);
    });

    it("a failed COUNT command is not 'a different count': it is an unknown outcome (70), and the held snapshot stays", () => {
      const { l, apply } = held();
      const r = apply({ env: { FAIL_COUNT: "1" } });
      expect(r.code).toBe(70);
      expect(r.out).toContain("TUGRA_RESTORE_RECOVERY_REQUIRED");
      expect(existsSync(join(l.dst.vols, RB, ".tugra_snapshot_complete"))).toBe(true);
      expect(readFileSync(join(l.dst.vols, RB, "files", "precious.txt"), "utf8")).toBe("the earlier archive");
    });

    it("the marker sits OUTSIDE the copied data: the snapshot's files/ holds exactly the volume's files and a put-back never has to remove anything", () => {
      const { l, apply } = held();
      expect(apply().code).toBe(0);
      expect(readdirSync(join(l.dst.vols, RB, "files")).sort()).toEqual(["precious.txt"]);
      expect(readdirSync(join(l.dst.vols, RB)).sort()).toEqual([".tugra_snapshot_complete", "files"]);
    });

    it("a LATE publisher replacing a canonical part after its verification does not reach the extract: the parts were pinned first", () => {
      const { l, apply, dstVol, packed } = held();
      const swapped = apply({ env: { SWAP_CANON: join(l.dst.staging, MOVE_ID, "0", "p.00001") } });
      expect(swapped.code).toBe(0); // the pinned bytes were read, not the garbage a late attempt put under the canonical name
      expect(parseMoveApplyOk(swapped.out)).toBe(packed.entries);
      expect(existsSync(join(dstVol, "random.bin"))).toBe(true);
    });

    it("a snapshot that was never completed (no marker) cannot be trusted: it is made again from the intact volume", () => {
      const { l, apply, dstVol } = held();
      mkdirSync(join(l.dst.vols, RB, "junk"), { recursive: true });
      mkdirSync(join(l.dst.vols, `${RB}.labels`), { recursive: true });
      writeFileSync(join(l.dst.vols, `${RB}.labels`, "tugra.restore-rb"), `${MOVE_ID}_0`);
      const r = apply();
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("TUGRA_VX_SNAPSHOT_REUSED");
      expect(readFileSync(join(l.dst.vols, RB, "files", "precious.txt"), "utf8")).toBe("the earlier archive");
      expect(existsSync(join(l.dst.vols, RB, "junk"))).toBe(false);
      void dstVol;
    });

    it("the release script removes the held snapshot only when its label proves it is ours, and reports what it did", () => {
      const { l, apply } = held();
      apply();
      const r = l.dst.run(buildMoveSnapshotReleaseScript(`${MOVE_ID}_0`));
      expect(parseMoveVolResults(r.out, [RB], "TUGRA_VX_RELEASE_DONE")).toEqual({ complete: true, leftover: [] });
      expect(existsSync(join(l.dst.vols, RB))).toBe(false);
      expect(l.dst.run(buildMoveSnapshotReleaseScript(`${MOVE_ID}_0`)).out).toContain(`TUGRA_VX_VOL ${RB} absent`);
      expect(() => buildMoveSnapshotReleaseScript("a;rm -rf /")).toThrow();
    });

    it("without the hold the snapshot goes at the end of a successful apply, exactly as before (fresh volumes)", () => {
      const { l, apply } = held();
      expect(apply({ hold: false }).code).toBe(0);
      expect(existsSync(join(l.dst.vols, RB))).toBe(false);
    });

    it("the manifest is checked in full BEFORE the wipe: a part that changed after it was received aborts with 72 and the volume is untouched", () => {
      const { l, apply, dstVol } = held();
      const f = join(l.dst.staging, MOVE_ID, "0", "p.00001");
      const b = readFileSync(f);
      writeFileSync(f, Buffer.concat([b.subarray(0, b.length - 1), Buffer.from([b[b.length - 1] ^ 1])])); // one flipped bit, same size
      const r = apply();
      expect(r.code).toBe(72);
      expect(r.out).toContain("part 00001 failed verification");
      expect(readFileSync(join(dstVol, "precious.txt"), "utf8")).toBe("the earlier archive");
      expect(existsSync(join(l.dst.vols, RB))).toBe(false);
    });

    it("a missing part, or one of the wrong size, is refused before the wipe too", () => {
      for (const damage of ["missing", "short"] as const) {
        const { l, apply, dstVol } = held();
        const f = join(l.dst.staging, MOVE_ID, "0", "p.00000");
        if (damage === "missing") rmSync(f);
        else writeFileSync(f, readFileSync(f).subarray(0, 10));
        expect(apply().code).toBe(72);
        expect(readFileSync(join(dstVol, "precious.txt"), "utf8")).toBe("the earlier archive");
      }
    });

    it("only the manifest's parts are read: stray files in the staging dir (a late attempt's temp file, a leftover part) never reach the volume", () => {
      const { l, apply, dstVol } = held();
      const dir = join(l.dst.staging, MOVE_ID, "0");
      writeFileSync(join(dir, "p.00000.tmp.AbC123"), "garbage that a p.* wildcard would feed to gunzip");
      writeFileSync(join(dir, "p.99999"), "a part that is not in the manifest");
      const r = apply();
      expect(r.code).toBe(0);
      expect(existsSync(join(dstVol, "random.bin"))).toBe(true);
    });
  });

  describe("every receive attempt has its own temp file (finding 5)", () => {
    function recvSetup() {
      const l = lab();
      seedSource(l.src);
      l.src.run(buildMovePackScript({ moveId: MOVE_ID, idx: 0, dockerVolume: VOL, partBytes: 1024 }));
      const info = parseMovePart(l.src.run(buildMovePartStatScript(MOVE_ID, 0, 0)).out)!;
      const dir = join(l.dst.staging, MOVE_ID, "0");
      const path = relayPath();
      const send = () => l.src.run(buildMoveSendScript({ moveId: MOVE_ID, idx: 0, part: 0, path }));
      const recv = () => l.dst.run(buildMoveRecvScript({ moveId: MOVE_ID, idx: 0, part: 0, path, size: info.size, sha256: info.sha256 }));
      return { l, info, dir, send, recv };
    }

    it("an older attempt's temp file, still there while its command unwinds, is neither removed nor published by the next attempt", () => {
      const { dir, send, recv } = recvSetup();
      mkdirSync(dir, { recursive: true });
      const old = join(dir, "p.00000.tmp.OLDOLD");
      writeFileSync(old, "half of an earlier download");
      send();
      expect(recv().code).toBe(0);
      expect(existsSync(old)).toBe(true); // untouched
      expect(readFileSync(join(dir, "p.00000")).length).toBeGreaterThan(0);
      expect(readdirSync(dir).filter((n) => n.includes(".tmp.") && n !== "p.00000.tmp.OLDOLD")).toEqual([]); // this attempt cleaned its own
    });

    it("a late attempt that finishes after the part is already published leaves the verified file exactly as it is", () => {
      const { dir, send, recv, info } = recvSetup();
      send();
      expect(recv().code).toBe(0);
      const first = readFileSync(join(dir, "p.00000"));
      send();
      expect(recv().code).toBe(0);
      expect(readFileSync(join(dir, "p.00000")).equals(first)).toBe(true);
      expect(sha(first)).toBe(info.sha256);
      expect(readdirSync(dir).filter((n) => n.includes(".tmp."))).toEqual([]);
    });
  });
});
