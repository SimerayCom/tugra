import {
  buildVolumeBackupScript,
  buildVolumeRestoreScript,
  quiesceLines,
  buildVolumeImportScript,
  buildVolumeDeleteScript,
  buildVolumeExportUrlScript,
  parseShareUrl,
  volumeBackupFilename,
  BACKUP_HELPER_IMAGE,
  safeWipeExtract,
  buildComposeDumpScript,
  DUMP_NONEMPTY,
  buildComposeDumpRestoreScript,
  dumpBackupFilename,
} from "./volume-backup-script";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { installFlockStandIn } from "../update/flock-stand-in";
import type { DestinationSpec } from "../backups/destination";

const LOCAL: DestinationSpec = { type: "LOCAL", encryption: { enabled: false, key: "" } };
const S3: DestinationSpec = {
  type: "S3",
  s3: { bucket: "b", region: "r", endpoint: "s3.example.com", accessKey: "AK", secretKey: "SK", prefix: "tugra" },
  encryption: { enabled: false, key: "" },
};
const ENC: DestinationSpec = { type: "LOCAL", encryption: { enabled: true, key: "pass" } };

describe("volume-backup-script — encryption, suffix-driven restore, atomic local write", () => {
  it("encrypted backup: gpg preflight is the first guard (after set -e/pipefail) and the key is shq-safe", () => {
    const s = buildVolumeBackupScript("a1", "data", "v", "t.tar.gz.gpg", { type: "LOCAL", encryption: { enabled: true, key: "k'ey" } });
    expect(s.split("\n").slice(0, 3)).toEqual(["set -e", "set -o pipefail", expect.stringContaining("TUGRA_GPG_MISSING")]);
    expect(s).toContain(`export TUGRA_GPG_KEY='k'\\''ey'`);
  });

  it("unencrypted LOCAL / S3 backup scripts have no preflight and write straight to the destination; the stage's stderr goes through the bounded collector and the size is one record, last", () => {
    const local = buildVolumeBackupScript("a1", "data", "v", "t.tar.gz", LOCAL, "0123456789abcdef");
    const lines = local.split("\n");
    expect(lines.slice(0, 2)).toEqual(["set -e", "set -o pipefail"]);
    expect(lines).toContain("mkdir -p /etc/tugra/volume-backups/a1/data");
    expect(local).toContain(`{ docker run --rm -v 'v':/data:ro ${BACKUP_HELPER_IMAGE} tar -C /data -cf - . | gzip > /etc/tugra/volume-backups/a1/data/t.tar.gz; } 2>&1 1>/dev/null`);
    expect(local).not.toContain(".part");
    expect(lines[lines.length - 1]).toBe("printf '\\nTUGRA_BACKUP_SIZE.0123456789abcdef=%s\\n' \"$__sz\"");
    expect(buildVolumeBackupScript("a1", "data", "v", "t.tar.gz", S3)).not.toContain("TUGRA_GPG_MISSING");
  });

  it("an encrypted LOCAL write is atomic: .part then mv, stat on the final path", () => {
    const s = buildVolumeBackupScript("a1", "data", "v", "t.tar.gz.gpg", ENC);
    const f = "/etc/tugra/volume-backups/a1/data/t.tar.gz.gpg";
    expect(s).toContain(`> ${f}.part`);
    expect(s).toContain(`mv ${f}.part ${f}`);
    expect(s.indexOf(`> ${f}.part`)).toBeLessThan(s.indexOf("mv "));
    expect(s).toContain(`stat -c %s '${f}'`);
  });

  it("an encrypted LOCAL write reaps its own .part on failure and sweeps stale ones; the unencrypted script has neither", () => {
    const f = "/etc/tugra/volume-backups/a1/data/t.tar.gz.gpg";
    const s = buildVolumeBackupScript("a1", "data", "v", "t.tar.gz.gpg", ENC);
    expect(s).toContain(`trap 'rm -f ${f}.part' EXIT`);
    expect(s.indexOf("trap ")).toBeLessThan(s.indexOf(`> ${f}.part`));
    expect(s).toContain("find /etc/tugra/volume-backups/a1/data -maxdepth 1 -name '*.part' -mmin +1440 -delete");
    expect(buildVolumeBackupScript("a1", "data", "v", "t.tar.gz", LOCAL)).not.toMatch(/trap|\.part/);
  });

  it("restore decrypts by the .gpg SUFFIX, not the destination flag", () => {
    const gpgFile = buildVolumeRestoreScript("a1", "data", "v", "t.tar.gz.gpg", ENC, "r1");
    expect(gpgFile).toContain("--decrypt");
    expect(gpgFile).toContain("TUGRA_GPG_MISSING");
    // a pre-fix CLEARTEXT row on an encrypted destination still restores, with no gpg stage
    const plain = buildVolumeRestoreScript("a1", "data", "v", "t.tar.gz", ENC, "r1");
    expect(plain).not.toContain("--decrypt");
    expect(plain).not.toContain("TUGRA_GPG_MISSING");
    expect(plain).toContain("gunzip");
  });

  it("a .gpg object whose destination has no key fails loud before any script is built", () => {
    expect(() => buildVolumeRestoreScript("a1", "data", "v", "t.tar.gz.gpg", LOCAL, "r1")).toThrow(
      "backup is encrypted but the destination has no key (destination deleted?)",
    );
  });
});

describe("volume-backup-script", () => {
  it("LOCAL: tars the docker volume → gzip → file, prints size", () => {
    const s = buildVolumeBackupScript("a1", "data", "tugra_appv_a1_data", "20260101.tar.gz", LOCAL);
    expect(s).toContain(`docker run --rm -v 'tugra_appv_a1_data':/data:ro ${BACKUP_HELPER_IMAGE} tar -C /data -cf - .`);
    expect(s).toContain("| gzip");
    expect(s).toContain("> /etc/tugra/volume-backups/a1/data/20260101.tar.gz");
    expect(s).toContain("stat -c %s '/etc/tugra/volume-backups/a1/data/20260101.tar.gz'");
    expect(s).not.toContain("gpg");
  });

  it("S3: pipes to mc under <prefix>/<appId>/<vol>/<file> and reports size", () => {
    const fn = volumeBackupFilename("20260101", S3);
    const s = buildVolumeBackupScript("a1", "data", "tugra_appv_a1_data", fn, S3);
    expect(s).toContain("MC_HOST_tdest=");
    expect(s).toContain("mc --quiet pipe tdest/b/tugra/a1/data/20260101.tar.gz");
    expect(s).toContain("mc stat --json tdest/b/tugra/a1/data/20260101.tar.gz");
  });

  it("encryption adds a gpg stage and a .gpg suffix", () => {
    const fn = volumeBackupFilename("20260101", ENC);
    expect(fn).toBe("20260101.tar.gz.gpg");
    const s = buildVolumeBackupScript("a1", "data", "v", fn, ENC);
    expect(s).toContain("gpg --batch --yes --passphrase-fd 3 --symmetric --cipher-algo AES256 3<<<\"${TUGRA_GPG_KEY:?the backup passphrase is not set}\"");
  });

  it("restore validates the tar + snapshots for rollback BEFORE wiping, and marks success (corrupt archive never destroys data)", () => {
    const s = buildVolumeRestoreScript("a1", "data", "tugra_appv_a1_data", "20260101.tar.gz", LOCAL, "r1");
    expect(s).toContain("gunzip");
    expect(s).toContain("TMP=$(mktemp)");
    expect(s).toContain('> "$TMP"'); // decode staged to temp BEFORE the volume is touched
    expect(s).toContain("set -o pipefail");
    // validate the tar LAYER before any destructive step (a valid gzip wrapping a corrupt tar aborts here)
    expect(s).toContain('tar -tf - < "$TMP"');
    expect(s).toContain('[ -s "$TMP.list" ]'); // empty/all-zero archive guard (would otherwise wipe to empty)
    expect(s).toContain("unsafe archive entry"); // absolute / .. traversal reject
    expect(s).toContain("LC_ALL=C grep"); // locale-independent traversal match
    // snapshot the live volume (labelled for discovery/cleanup) so a failed/interrupted extract rolls back
    expect(s).toContain("docker volume create --label tugra.restore-rb='r1' 'tugra_restore_rb_r1'");
    expect(s).toContain("find . -mindepth 1 -delete");
    expect(s).toContain("tar -xf -");
    expect(s).toContain('< "$TMP"'); // extract reads the staged temp, not a live pipe
    expect(s).toContain("echo TUGRA_RESTORE_OK"); // success marker the hub requires
    expect(s).toContain("TUGRA_RESTORE_RECOVERY_REQUIRED"); // rollback-also-failed signal
    // validation + snapshot MUST come before the destructive wipe — the whole point of the fix
    expect(s.indexOf('tar -tf - < "$TMP"')).toBeLessThan(s.indexOf("find . -mindepth 1 -delete"));
    expect(s.indexOf("docker volume create")).toBeLessThan(s.indexOf("find . -mindepth 1 -delete"));
  });

  it("delete removes the local file or the S3 object", () => {
    expect(buildVolumeDeleteScript("a1", "data", "x.tar.gz", LOCAL)).toContain("rm -f /etc/tugra/volume-backups/a1/data/x.tar.gz");
    expect(buildVolumeDeleteScript("a1", "data", "x.tar.gz", S3)).toContain("mc rm tdest/b/tugra/a1/data/x.tar.gz");
  });

  describe("buildVolumeImportScript", () => {
    it("stages the fetch, validates + snapshots before wipe, keeps --no-same-owner (a bad fetch never touches the volume)", () => {
      const s = buildVolumeImportScript("tugra_appv_a1_data", "https://x.example/dump.tar.gz", "r2", {
        encrypted: false,
        key: "",
        gzip: true,
      });
      expect(s).toContain("TMP=$(mktemp)");
      expect(s).toContain("curl -fsSL --proto '=https,http' --proto-redir '=https,http' --max-redirs 5 'https://x.example/dump.tar.gz'");
      expect(s).toContain("| gunzip");
      expect(s).toContain('> "$TMP"'); // decode staged to temp BEFORE the volume is touched
      expect(s).toContain("set -o pipefail"); // a failed url/key/gzip aborts (set -e) before the wipe
      expect(s).toContain('tar -tf - < "$TMP"'); // validate the tar layer before any destructive step
      expect(s).toContain("docker volume create --label tugra.restore-rb='r2' 'tugra_restore_rb_r2'"); // labelled rollback snapshot
      expect(s).toContain("find . -mindepth 1 -delete");
      expect(s).toContain("tar --no-same-owner -xf -"); // untrusted tar → no arbitrary ownership
      expect(s).toContain('< "$TMP"'); // extract reads the staged temp, not a live pipe
      expect(s).toContain("echo TUGRA_RESTORE_OK");
      // validation MUST come before the destructive wipe
      expect(s.indexOf('tar -tf - < "$TMP"')).toBeLessThan(s.indexOf("find . -mindepth 1 -delete"));
      expect(s).not.toContain("gpg");
    });

    it("shell-quotes a URL with metacharacters (no command injection)", () => {
      const s = buildVolumeImportScript("v", "https://x/$(touch pwned).tar", "r", { encrypted: false, key: "", gzip: true });
      expect(s).toContain("'https://x/$(touch pwned).tar'"); // inside single quotes → inert
    });

    it("omits gunzip when gzip:false", () => {
      const s = buildVolumeImportScript("v", "https://x/dump.tar", "r", { encrypted: false, key: "", gzip: false });
      expect(s).not.toContain("gunzip");
    });

    it("adds a gpg -d stage (passphrase quoted) when encrypted", () => {
      const s = buildVolumeImportScript("v", "https://x/d.tar.gz.gpg", "r", { encrypted: true, key: "pass", gzip: true });
      expect(s).toContain("gpg --batch --yes --passphrase-fd 3 --decrypt 3<<<\"${TUGRA_GPG_KEY:?the backup passphrase is not set}\"");
      // decode order: fetch → decrypt → gunzip
      expect(s.indexOf("curl")).toBeLessThan(s.indexOf("gpg"));
      expect(s.indexOf("gpg")).toBeLessThan(s.indexOf("gunzip"));
    });

    it("leaves the decode UNBOUNDED for the trusted user path (no maxDecodedBytes)", () => {
      const s = buildVolumeImportScript("v", "https://x/d.tar.gz", "r", { encrypted: false, key: "", gzip: true });
      expect(s).not.toContain("head -c"); // the user-driven import-from-url path is unchanged
      expect(s).not.toMatch(/exceeds the \d+-byte cap/);
    });

    it("bounds the DECODED size with head -c + a size check when a cap is given (gzip-bomb guard)", () => {
      const s = buildVolumeImportScript("v", "https://x/d.tar.gz", "r", { encrypted: false, key: "", gzip: true, maxDecodedBytes: 1000 });
      expect(s).toContain("| head -c 1001"); // cap + 1 so the exact-boundary case is detectable
      expect(s).toContain('if [ "$(wc -c < "$TMP")" -gt 1000 ]'); // explicit boundary check
      expect(s).toMatch(/exceeds the 1000-byte cap/);
      // the bound is applied to the decoded stream BEFORE the wipe
      expect(s.indexOf("head -c")).toBeLessThan(s.indexOf("find . -mindepth 1 -delete"));
      expect(s.indexOf("wc -c")).toBeLessThan(s.indexOf("find . -mindepth 1 -delete"));
    });
  });
});

describe("volume export url (migration)", () => {
  it("builds an mc share download presigned-URL command against the backup's object", () => {
    const s = buildVolumeExportUrlScript("a1", "data", "20260101.tar.gz", S3, "24h");
    expect(s).toContain("command -v mc"); // MC_INSTALL bootstrap
    expect(s).toContain("mc share download --expire '24h' --json 'tdest/b/tugra/a1/data/20260101.tar.gz'");
    expect(s).toContain("MC_HOST_tdest="); // creds via env, not written to disk
  });

  it("refuses a LOCAL destination (no presignable object)", () => {
    expect(() => buildVolumeExportUrlScript("a1", "data", "f.tar.gz", LOCAL, "24h")).toThrow(/S3/);
  });

  it("parseShareUrl extracts the presigned url, tolerates noise + absence", () => {
    expect(parseShareUrl('installing mc\n{"status":"success","url":"tdest/b/k","share":"https://s3.example.com/b/k?X-Amz=sig","expiry":86400}')).toBe(
      "https://s3.example.com/b/k?X-Amz=sig",
    );
    expect(parseShareUrl("no json here")).toBeNull();
    expect(parseShareUrl('{"status":"error","error":{"message":"nope"}}')).toBeNull(); // no share field
  });
});

describe("backup helper image", () => {
  it("pins the tar/restore helper to a tag + sha256 digest (was a bare alpine :latest)", () => {
    expect(BACKUP_HELPER_IMAGE).toMatch(/^alpine:[\w.]+@sha256:[a-f0-9]{64}$/);
  });
});

// ── FULL-output goldens (captured from the pre-refactor builders). safeWipeExtract grew an optional input mode for
// the app-move transfer; the default (staged $TMP) path must stay byte-identical, so these pin every line. ──
describe("restore/import scripts — byte-for-byte goldens (default input mode)", () => {
  const IMG = BACKUP_HELPER_IMAGE;
  const wipeTail = (rid: string, vol: string, tarFlags: string) => [
    `docker run --rm -i ${IMG} tar -tf - < "$TMP" > "$TMP.list" 2>/dev/null || { echo "invalid archive" >&2; exit 72; }`,
    `[ -s "$TMP.list" ] || { echo "empty archive" >&2; exit 72; }`,
    `if LC_ALL=C grep -Eq '^/|(^|/)[.][.](/|$)' "$TMP.list"; then echo "unsafe archive entry" >&2; exit 72; fi`,
    `docker volume create --label tugra.restore-rb='${rid}' 'tugra_restore_rb_${rid}' >/dev/null || { echo "snapshot volume create failed" >&2; exit 72; }`,
    `docker run --rm -v '${vol}':/src:ro -v 'tugra_restore_rb_${rid}':/dst ${IMG} sh -c 'cp -a /src/. /dst/' || { docker volume rm 'tugra_restore_rb_${rid}' >/dev/null 2>&1 || true; echo "snapshot failed" >&2; exit 72; }`,
    `if docker run --rm -i -v '${vol}':/data ${IMG} sh -c 'cd /data && find . -mindepth 1 -delete; tar ${tarFlags}-xf -' < "$TMP"; then`,
    `  docker volume rm 'tugra_restore_rb_${rid}' >/dev/null 2>&1 || true`,
    `  echo TUGRA_RESTORE_OK`,
    `elif docker run --rm -v 'tugra_restore_rb_${rid}':/src:ro -v '${vol}':/data ${IMG} sh -c 'cd /data && find . -mindepth 1 -delete; cp -a /src/. /data/'; then`,
    `  docker volume rm 'tugra_restore_rb_${rid}' >/dev/null 2>&1 || true`,
    `  echo TUGRA_RESTORE_FAILED_ROLLED_BACK >&2; exit 71`,
    `else`,
    `  echo "TUGRA_RESTORE_RECOVERY_REQUIRED rollback=tugra_restore_rb_${rid}" >&2; exit 70`,
    `fi`,
  ];

  it("buildVolumeRestoreScript (LOCAL): the complete script", () => {
    expect(buildVolumeRestoreScript("app1", "data", "tugra_appv_app1_data", "20260101.tar.gz", LOCAL, "rid1")).toBe(
      [
        "set -e",
        "set -o pipefail",
        "TMP=$(mktemp)",
        `trap 'rm -f "$TMP" "$TMP.list"' EXIT`,
        `cat /etc/tugra/volume-backups/app1/data/20260101.tar.gz | gunzip > "$TMP"`,
        // the containers that mount the volume stop for the overwrite and start again whatever happens (tested in real bash below)
        // one backup or restore of the volume at a time: a running backup is waited for
        `if command -v flock >/dev/null 2>&1; then mkdir -p "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"; exec 8>>"\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.lock; TUGRA_W=0; until flock -n 8; do if [ "$TUGRA_W" -ge 360 ]; then echo "TUGRA_VOLUME_BUSY: a backup of this volume is still running" >&2; exit 76; fi; sleep 5; TUGRA_W=$((TUGRA_W + 5)); done; else echo "TUGRA: flock(1) is not installed on this server, so backups and restores of a volume are not kept apart" >&2; fi`,
        'TUGRA_KEEP=""',
        ...quiesceLines("tugra_appv_app1_data", "rid1").map((l) =>
          l === "trap tugra_quiesce_back EXIT"
            ? `trap 'rc=$?; kill "$TUGRA_KEEP" 2>/dev/null || true; rm -f "$TMP" "$TMP.list" 2>/dev/null || true; if [ "$rc" -eq 70 ]; then rm -f "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.rid1.ids; echo "TUGRA_QUIESCE left stopped"; exit 70; fi; ( tugra_quiesce_back ) || { [ "$rc" -eq 0 ] && exit 75; exit "$rc"; }' EXIT`
            : l,
        ),
        `if [ -f "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.rid1.ids ]; then ( while sleep "\${TUGRA_QUIESCE_KEEP_S:-60}"; do kill -0 $$ 2>/dev/null || exit 0; [ -f "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.rid1.ids ] || exit 0; touch "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.rid1.ids; done ) >/dev/null 2>&1 </dev/null 8>&- & TUGRA_KEEP=$!; fi`,
        ...wipeTail("rid1", "tugra_appv_app1_data", ""),
      ].join("\n"),
    );
  });

  it("buildVolumeImportScript (plain gzip): the complete script (--no-same-owner)", () => {
    expect(buildVolumeImportScript("tugra_appv_app1_data", "https://x.example/d.tgz", "rid2", { encrypted: false, key: "", gzip: true })).toBe(
      [
        "set -e",
        "set -o pipefail",
        "TMP=$(mktemp)",
        `trap 'rm -f "$TMP" "$TMP.list"' EXIT`,
        `curl -fsSL --proto '=https,http' --proto-redir '=https,http' --max-redirs 5 'https://x.example/d.tgz' | gunzip > "$TMP"`,
        `if command -v flock >/dev/null 2>&1; then mkdir -p "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"; exec 8>>"\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.lock; flock -n 8 || { echo "TUGRA_VOLUME_BUSY: a backup or restore of this volume is running" >&2; exit 76; }; else echo "TUGRA: flock(1) is not installed on this server, so backups and restores of a volume are not kept apart" >&2; fi`,
        ...wipeTail("rid2", "tugra_appv_app1_data", "--no-same-owner "),
      ].join("\n"),
    );
  });

  it("buildVolumeImportScript (encrypted, decoded-size cap): the complete script", () => {
    expect(buildVolumeImportScript("tugra_appv_app1_data", "https://x.example/d.tgz", "rid3", { encrypted: true, key: "k3y", gzip: false, maxDecodedBytes: 1000 })).toBe(
      [
        "set -e",
        "set -o pipefail",
        "export TUGRA_GPG_KEY='k3y'",
        "TMP=$(mktemp)",
        `trap 'rm -f "$TMP" "$TMP.list"' EXIT`,
        `curl -fsSL --proto '=https,http' --proto-redir '=https,http' --max-redirs 5 'https://x.example/d.tgz' | gpg --batch --yes --passphrase-fd 3 --decrypt 3<<<"\${TUGRA_GPG_KEY:?the backup passphrase is not set}" | head -c 1001 > "$TMP"`,
        `if [ "$(wc -c < "$TMP")" -gt 1000 ]; then echo "decoded volume exceeds the 1000-byte cap" >&2; exit 1; fi`,
        `if command -v flock >/dev/null 2>&1; then mkdir -p "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"; exec 8>>"\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.lock; flock -n 8 || { echo "TUGRA_VOLUME_BUSY: a backup or restore of this volume is running" >&2; exit 76; }; else echo "TUGRA: flock(1) is not installed on this server, so backups and restores of a volume are not kept apart" >&2; fi`,
        ...wipeTail("rid3", "tugra_appv_app1_data", "--no-same-owner "),
      ].join("\n"),
    );
  });
});

describe("safeWipeExtract — stream input (app move)", () => {
  const IMG = BACKUP_HELPER_IMAGE;
  const vol = "tugra_appv_app1_data";

  it("the default input is byte-identical to an explicit {kind:'tmp'}", () => {
    expect(safeWipeExtract(vol, "r1", "")).toEqual(safeWipeExtract(vol, "r1", "", { kind: "tmp" }));
    expect(safeWipeExtract(vol, "r1", "--no-same-owner ")).toEqual(safeWipeExtract(vol, "r1", "--no-same-owner ", { kind: "tmp" }));
  });

  it("stream mode swaps ONLY the two input lines (double-stream: validate, then extract); everything else is identical", () => {
    const tmp = safeWipeExtract(vol, "r1", "");
    const stream = safeWipeExtract(vol, "r1", "", { kind: "stream", fn: "vx_stream" });
    expect(stream).toHaveLength(tmp.length);
    const diff = stream.map((l, i) => [l, tmp[i]]).filter(([a, b]) => a !== b);
    expect(diff).toHaveLength(2);
    expect(stream[0]).toBe(`vx_stream | docker run --rm -i ${IMG} tar -tf - > "$TMP.list" 2>/dev/null || { echo "invalid archive" >&2; exit 72; }`);
    expect(stream.find((l) => l.startsWith("if vx_stream"))).toBe(`if vx_stream | docker run --rm -i -v '${vol}':/data ${IMG} sh -c 'cd /data && find . -mindepth 1 -delete; tar -xf -'; then`);
    expect(stream.join("\n")).not.toContain('< "$TMP"'); // the decoded tar is never read from a staged file
    expect(stream.join("\n")).not.toContain('"$TMP"'); // ...nor written (only $TMP.list is)
  });

  it("stream mode keeps the exit contract (72 before the wipe, 71 rolled back, 70 recovery) and the rollback snapshot", () => {
    const s = safeWipeExtract(vol, "r1", "", { kind: "stream", fn: "vx_stream" }).join("\n");
    for (const c of ["exit 72", "exit 71", "exit 70", "TUGRA_RESTORE_OK", "tugra_restore_rb_r1", "docker volume create --label tugra.restore-rb='r1'"]) expect(s).toContain(c);
  });

  it("keeps the caller's tar flags (a move preserves ownership: tarFlags empty)", () => {
    expect(safeWipeExtract(vol, "r1", "", { kind: "stream", fn: "f" }).join("\n")).toContain("tar -xf -");
    expect(safeWipeExtract(vol, "r1", "--no-same-owner ", { kind: "stream", fn: "f" }).join("\n")).toContain("tar --no-same-owner -xf -");
  });

  it("the stream function name is a constant identifier: anything else throws", () => {
    for (const bad of ["a b", "a;b", "$(x)", "", "1abc", "a|b", "f\nx"]) expect(() => safeWipeExtract(vol, "r1", "", { kind: "stream", fn: bad })).toThrow(/stream function/);
  });
});

describe("safeWipeExtract — drain (opt-in, stream input only)", () => {
  const IMG = BACKUP_HELPER_IMAGE;
  const vol = "tugra_appv_app1_data";

  it("without drain (absent or false) the output is byte-identical to the existing stream mode", () => {
    const base = safeWipeExtract(vol, "r1", "", { kind: "stream", fn: "vx_stream" });
    expect(safeWipeExtract(vol, "r1", "", { kind: "stream", fn: "vx_stream", drain: false })).toEqual(base);
    expect(safeWipeExtract(vol, "r1", "--no-same-owner ", { kind: "stream", fn: "f", drain: false })).toEqual(safeWipeExtract(vol, "r1", "--no-same-owner ", { kind: "stream", fn: "f" }));
  });

  it("drain swaps ONLY the two consumer lines: tar's exit code is kept and the rest of stdin is drained", () => {
    const base = safeWipeExtract(vol, "r1", "", { kind: "stream", fn: "vx_stream" });
    const d = safeWipeExtract(vol, "r1", "", { kind: "stream", fn: "vx_stream", drain: true });
    expect(d).toHaveLength(base.length);
    expect(d.map((l, i) => [l, base[i]]).filter(([a, b]) => a !== b)).toHaveLength(2);
    expect(d[0]).toBe(`vx_stream | docker run --rm -i ${IMG} sh -c 'tar -tf -; r=$?; cat >/dev/null; exit $r' > "$TMP.list" 2>/dev/null || { echo "invalid archive" >&2; exit 72; }`);
    expect(d.find((l) => l.startsWith("if vx_stream"))).toBe(
      `if vx_stream | docker run --rm -i -v '${vol}':/data ${IMG} sh -c 'cd /data && find . -mindepth 1 -delete; tar -xf -; r=$?; cat >/dev/null; exit $r'; then`,
    );
  });

  it("drain keeps the caller's tar flags and the exit contract", () => {
    const s = safeWipeExtract(vol, "r1", "--no-same-owner ", { kind: "stream", fn: "f", drain: true }).join("\n");
    expect(s).toContain("tar --no-same-owner -xf -; r=$?; cat >/dev/null; exit $r");
    for (const c of ["exit 72", "exit 71", "exit 70", "TUGRA_RESTORE_OK"]) expect(s).toContain(c);
  });

  it("drain has no effect in tmp mode", () => {
    // @ts-expect-error drain only exists on the stream variant
    expect(safeWipeExtract(vol, "r1", "", { kind: "tmp", drain: true })).toEqual(safeWipeExtract(vol, "r1", ""));
  });
});

describe("a compose service's database dump", () => {
  const dump = { service: "db", dump: "pg_dumpall -U postgres", restore: "psql -U 'postgres'" };

  it("runs the dump in the service's running container (found by its compose labels), gzipped into the destination", () => {
    const sc = buildComposeDumpScript("a1", "dump-db", "tugra_a1", dump, "t.dump.gz", LOCAL, "0123abcd");
    expect(() => execFileSync("bash", ["-n"], { input: sc })).not.toThrow();
    expect(sc).toContain("docker ps -q --filter 'label=com.docker.compose.project=tugra_a1' --filter 'label=com.docker.compose.service=db'");
    expect(sc).toMatch(/\[ -n "\$C" \] \|\| \{ echo "TUGRA_DUMP_NO_CONTAINER service=db" >&2; exit 72; \}/);
    expect(sc).toContain(`docker exec "$C" sh -c 'pg_dumpall -U postgres' | ${DUMP_NONEMPTY} | gzip`);
    // the same destination and size handling as a volume item
    expect(sc).toContain("/a1/dump-db/t.dump.gz");
    expect(sc.indexOf("docker ps -q")).toBeLessThan(sc.indexOf("docker exec"));
  });

  it("a dump that wrote nothing fails the run (never a tiny 'backup' of nothing); any other output passes through byte for byte", () => {
    const empty = spawnSync("bash", ["-o", "pipefail", "-c", `printf '' | ${DUMP_NONEMPTY} | gzip > /dev/null`], { encoding: "utf8" });
    expect(empty.status).toBe(65);
    expect(empty.stderr).toContain("TUGRA_DUMP_EMPTY");
    const bytes = Buffer.from([0x50, 0x47, 0x00, 0xff, 0x0a, 0x01]);
    const through = spawnSync("bash", ["-o", "pipefail", "-c", `${DUMP_NONEMPTY}`], { input: bytes });
    expect(through.status).toBe(0);
    expect(Buffer.compare(through.stdout as Buffer, bytes)).toBe(0);
    const one = spawnSync("bash", ["-o", "pipefail", "-c", `${DUMP_NONEMPTY}`], { input: Buffer.from("x") });
    expect((one.stdout as Buffer).toString()).toBe("x");
  });

  it("encrypts and uploads like any backup item", () => {
    expect(buildComposeDumpScript("a1", "dump-db", "p", dump, "t.dump.gz.gpg", ENC, "0123abcd")).toContain("gpg");
    expect(buildComposeDumpScript("a1", "dump-db", "p", dump, "t.dump.gz", S3, "0123abcd")).toContain("mc --quiet pipe");
  });

  it("restore stages and decodes the dump first, then feeds it to the restore command in the running container", () => {
    const sc = buildComposeDumpRestoreScript("a1", "dump-db", "tugra_a1", dump, "t.dump.gz", LOCAL);
    expect(() => execFileSync("bash", ["-n"], { input: sc })).not.toThrow();
    // nothing reaches the database before the whole dump is read and decoded
    expect(sc.indexOf('> "$TMP"')).toBeLessThan(sc.indexOf("docker exec -i"));
    // the command is one single-quoted word whatever it contains (a quote inside it is closed, escaped and reopened)
    expect(sc).toContain(String.raw`docker exec -i "$C" sh -c 'psql -U '\''postgres'\''' < "$TMP"`);
    // no container: nothing touched (72); a restore command that fails may have applied part of it (70)
    expect(sc).toContain("exit 72");
    expect(sc).toContain("TUGRA_RESTORE_RECOVERY_REQUIRED");
    expect(sc.trim().endsWith("echo TUGRA_RESTORE_OK")).toBe(true);
  });

  it("a dump file is named for what it is", () => {
    expect(dumpBackupFilename("2026", LOCAL)).toBe("2026.dump.gz");
    expect(dumpBackupFilename("2026", ENC)).toBe("2026.dump.gz.gpg");
  });
});

describe("volume backup: stop-copy-start (quiesce: stop)", () => {
  const { quiesceLines, buildQuiesceRecoverScript, buildVolumeBackupScript: buildBackup } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
  const RUN = "0123456789abcdef";
  const MARKER = `shop_data.${RUN}.ids`;
  /** Age a marker past the stale limit (a run that ended long ago). */
  const age = (file: string) => {
    const t = new Date(Date.now() - 20 * 60_000);
    fs.utimesSync(file, t, t);
  };
  const fs = jest.requireActual("node:fs") as typeof import("node:fs");
  const os = jest.requireActual("node:os") as typeof import("node:os");
  const path = jest.requireActual("node:path") as typeof import("node:path");
  /**
   * Runs `script` (default: the lines then the copy, `ok` or a failing one) with a docker that lists `running`, logs what it is asked and
   * refuses to start the ids in `failStart`. The marker directory is a temp one (TUGRA_QUIESCE_DIR).
   */
  const run = (running: string, copyOk: boolean, o: { failStart?: string[]; gone?: string[]; script?: string; dir?: string } = {}): { log: string; out: string; code: number; dir: string; qdir: string } => {
    const dir = o.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "vbq-"));
    const qdir = path.join(dir, "q");
    const refuse = [
      ...(o.failStart ?? []).map((c) => `[ "$1 $2" = "start ${c}" ] && exit 1`),
      // a container that no longer exists: start fails and inspect says so
      ...(o.gone ?? []).flatMap((c) => [`[ "$1 $2" = "start ${c}" ] && { echo "Error: No such container: ${c}" >&2; exit 1; }`, `[ "$1 $2 $3" = "container inspect ${c}" ] && { echo "Error: No such container: ${c}" >&2; exit 1; }`]),
    ].join("\n");
    fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${dir}/log"\n${refuse}\n[ "$1" = ps ] && printf '%s' "${running}"\nexit 0\n`, { mode: 0o755 });
    const script = o.script ?? ["set -e", ...quiesceLines("shop_data", RUN), copyOk ? "echo copied" : "false"].join("\n");
    let out = "";
    let code = 0;
    try {
      out = execFileSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: qdir }, encoding: "utf8" });
    } catch (e) {
      out = String((e as { stdout?: string }).stdout ?? "");
      code = (e as { status?: number }).status ?? 1;
    }
    const log = fs.existsSync(path.join(dir, "log")) ? fs.readFileSync(path.join(dir, "log"), "utf8") : "";
    return { log, out, code, dir, qdir };
  };

  it("stops the running containers that mount the volume, copies, and starts the same ones again (each, counted); no marker is left", () => {
    const r = run("c1\nc2\n", true);
    expect(r.code).toBe(0);
    expect(r.log.split("\n").filter(Boolean)).toEqual(["ps -q --filter volume=shop_data", "stop -t 30 c1 c2", "start c1", "start c2"]);
    expect(r.out).toContain("TUGRA_QUIESCE stopped=2");
    expect(r.out).toContain("TUGRA_QUIESCE started=2");
    expect(fs.existsSync(path.join(r.qdir, MARKER))).toBe(false);
  });

  it("a container that does not start again fails the backup (exit 75) and says so; its marker stays for the hub to retry", () => {
    const r = run("c1\nc2\n", true, { failStart: ["c2"] });
    expect(r.code).toBe(75);
    expect(r.out).toContain("TUGRA_QUIESCE started=1");
    expect(r.out).toContain("did not start again");
    expect(fs.readFileSync(path.join(r.qdir, MARKER), "utf8")).toContain("c1 c2");
  });

  it("a run killed mid-copy (SIGKILL: no EXIT trap) leaves its marker; the hub's recovery script and the next run start what it stopped", () => {
    // the killed run: what it did before the kill (marker written, containers stopped), with the trap never running
    const killed = run("c1\n", true, { script: ["set -e", ...quiesceLines("shop_data", RUN), "trap - EXIT", "kill -9 $$"].join("\n") });
    expect(killed.code).not.toBe(0);
    expect(killed.log).toContain("stop -t 30 c1");
    expect(killed.log).not.toContain("start c1");
    expect(fs.existsSync(path.join(killed.qdir, MARKER))).toBe(true);
    // the hub's recovery after the failed run
    const rec = run("", true, { dir: killed.dir, script: buildQuiesceRecoverScript("shop_data", RUN) });
    expect(rec.code).toBe(0);
    expect(rec.log).toContain("start c1");
    expect(rec.out).toContain("TUGRA_QUIESCE recovered");
    expect(fs.existsSync(path.join(killed.qdir, MARKER))).toBe(false);
    // the recovery is a no-op without a marker
    const again = run("", true, { dir: killed.dir, script: buildQuiesceRecoverScript("shop_data", RUN) });
    expect(again.code).toBe(0);
    expect(again.out).not.toContain("recovered");
  });

  it("the next run starts what a killed run left stopped (its marker is past the stale limit) before it stops anything itself", () => {
    const killed = run("c1\n", true, { script: ["set -e", ...quiesceLines("shop_data", RUN), "trap - EXIT", "kill -9 $$"].join("\n") });
    age(path.join(killed.qdir, MARKER));
    const next = run("c1\n", true, { dir: killed.dir, script: ["set -e", ...quiesceLines("shop_data", "fedcba9876543210"), "echo copied"].join("\n") });
    const log = next.log.split("\n").filter(Boolean);
    const firstStart = log.indexOf("start c1");
    expect(firstStart).toBeGreaterThan(log.indexOf("stop -t 30 c1")); // the killed run's stop
    expect(log.slice(firstStart + 1)).toEqual(["ps -q --filter volume=shop_data", "stop -t 30 c1", "start c1"]); // recovered, then its own cycle
    expect(next.code).toBe(0);
    expect(fs.existsSync(path.join(killed.qdir, MARKER))).toBe(false);
  });

  it("a run never starts what a stale run of ANOTHER volume stopped, even one whose name starts with this one's (shop_data.old)", () => {
    const killed = run("c9\n", true, { script: ["set -e", ...quiesceLines("shop_data.old", RUN), "trap - EXIT", "kill -9 $$"].join("\n") });
    const other = `shop_data.old.${RUN}.ids`;
    age(path.join(killed.qdir, other));
    const next = run("", true, { dir: killed.dir, script: ["set -e", ...quiesceLines("shop_data", "fedcba9876543210"), "echo copied"].join("\n") });
    expect(next.code).toBe(0);
    expect(next.log).not.toContain("start c9");
    expect(fs.existsSync(path.join(killed.qdir, other))).toBe(true);
  });

  it("with stop-copy-start turned off since, a backup still starts what an interrupted run left stopped", () => {
    const killed = run("c1\n", true, { script: ["set -e", ...quiesceLines("shop_data", RUN), "trap - EXIT", "kill -9 $$"].join("\n") });
    age(path.join(killed.qdir, MARKER));
    const script = buildBackup("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, "fedcba9876543210", "none");
    const recover = script.split("\n").filter((l) => l.startsWith("for f in $(find "));
    expect(recover).toHaveLength(1);
    const next = run("", true, { dir: killed.dir, script: ["set -e", ...recover, "echo copied"].join("\n") });
    expect(next.out).toContain("TUGRA_QUIESCE recovered");
    expect(next.log).toContain("start c1");
    expect(fs.existsSync(path.join(killed.qdir, MARKER))).toBe(false);
  });

  it("a run never starts what another run of the same volume stopped a moment ago (that run may still be copying)", () => {
    const busy = run("c1\n", true, { script: ["set -e", ...quiesceLines("shop_data", RUN), "trap - EXIT", "kill -9 $$"].join("\n") }); // fresh marker, as a run mid-copy has
    const other = run("", true, { dir: busy.dir, script: ["set -e", ...quiesceLines("shop_data", "fedcba9876543210"), "echo copied"].join("\n") });
    expect(other.code).toBe(0);
    expect(other.log.split("\n").filter(Boolean).slice(-1)).toEqual(["ps -q --filter volume=shop_data"]); // started nothing of the other run
    expect(other.out).not.toContain("recovered");
    expect(fs.existsSync(path.join(busy.qdir, MARKER))).toBe(true);
  });

  it("a marker whose containers no longer exist is dropped; one whose Docker cannot be asked is kept", () => {
    const killed = run("c1\n", true, { script: ["set -e", ...quiesceLines("shop_data", RUN), "trap - EXIT", "kill -9 $$"].join("\n") });
    // Docker answers nothing useful for c1 (start and inspect both fail without "no such"): kept
    const down = run("", true, { dir: killed.dir, failStart: ["c1"], script: buildQuiesceRecoverScript("shop_data", RUN) });
    expect(down.code).toBe(0);
    expect(down.out).toContain("recovery incomplete");
    expect(fs.existsSync(path.join(killed.qdir, MARKER))).toBe(true);
    // c1 is gone (a redeploy replaced it): dropped, also with pipefail on (the backup script runs the same lines with it)
    const gone = run("", true, { dir: killed.dir, gone: ["c1"], script: ["set -o pipefail", buildQuiesceRecoverScript("shop_data", RUN)].join("\n") });
    expect(gone.code).toBe(0);
    expect(fs.existsSync(path.join(killed.qdir, MARKER))).toBe(false);
  });

  it("a recovery whose start fails keeps the marker, so the next one tries again", () => {
    const killed = run("c1\n", true, { script: ["set -e", ...quiesceLines("shop_data", RUN), "trap - EXIT", "kill -9 $$"].join("\n") });
    const failed = run("", true, { dir: killed.dir, failStart: ["c1"], script: buildQuiesceRecoverScript("shop_data", RUN) });
    expect(failed.log).toContain("start c1");
    expect(fs.existsSync(path.join(killed.qdir, MARKER))).toBe(true);
    const retry = run("", true, { dir: killed.dir, script: buildQuiesceRecoverScript("shop_data", RUN) });
    expect(retry.code).toBe(0);
    expect(fs.existsSync(path.join(killed.qdir, MARKER))).toBe(false);
  });

  it("an encrypted LOCAL backup keeps the app's restart: its `.part` cleanup trap calls the stop-copy-start one (one EXIT trap per shell)", () => {
    const enc = { type: "LOCAL" as const, encryption: { enabled: true, key: "k" } };
    const s = buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz.gpg", enc, undefined, "stop");
    const traps = s.split("\n").filter((l) => /^\s*trap .* EXIT$/.test(l));
    expect(traps[traps.length - 1]).toMatch(/^trap 'rm -f .*\.part 2>\/dev\/null \|\| true; tugra_quiesce_back' EXIT$/);
    // and without stop-copy-start the cleanup trap stays as it was
    const plain = buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz.gpg", enc);
    expect(plain).toMatch(/trap 'rm -f [^']*\.part' EXIT/);
    expect(plain).not.toContain("tugra_quiesce_back");
  });

  it("an encrypted LOCAL stop-copy-start run, executed: the copy fails after the `.part` trap is set, and the app is still started again", () => {
    const enc = { type: "LOCAL" as const, encryption: { enabled: true, key: "k" } };
    const full = buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz.gpg", enc, undefined, "stop");
    const lines = full.split("\n");
    const at = lines.findIndex((l) => /^trap 'rm -f .*\.part 2>\/dev\/null \|\| true; tugra_quiesce_back' EXIT$/.test(l));
    expect(at).toBeGreaterThan(-1);
    // the quiesce lines, then that very trap line (its path made unremovable, so the cleanup itself fails), then a failing copy
    // the `.part` path is a directory, so `rm -f` fails on every system (GNU rm ignores a missing path, not a directory)
    const script = ["set -e", ...quiesceLines("shop_data", RUN), 'mkdir -p "$TUGRA_QUIESCE_DIR/x.part"', lines[at].replace(/rm -f \S+\.part/, 'rm -f "$TUGRA_QUIESCE_DIR/x.part"'), "false"].join("\n");
    const r = run("c1\n", true, { script });
    expect(r.code).not.toBe(0);
    expect(r.log).toContain("start c1");
    expect(r.out).toContain("TUGRA_QUIESCE started=1");
  });

  it("starts them again when the copy fails (the backup fails, the app does not stay down)", () => {
    const r = run("c1\n", false);
    expect(r.code).not.toBe(0);
    expect(r.log).toContain("start c1");
  });

  it("with nothing running, stops and starts nothing", () => {
    const r = run("", true);
    expect(r.log.split("\n").filter(Boolean)).toEqual(["ps -q --filter volume=shop_data"]);
    expect(r.out).toContain("TUGRA_QUIESCE stopped=0");
  });

  it("is off unless asked: the default script stops nothing", () => {
    const plain = buildVolumeBackupScript("a1", "data", "shop_data", "f.tar.gz", LOCAL);
    expect(plain).not.toContain("docker stop");
    expect(plain).not.toContain("TUGRA_QUIESCE stopped");
    expect(plain).not.toContain("tugra_quiesce_back"); // nothing of its own to start again (it only recovers an earlier run's stale marker)
    expect(buildVolumeBackupScript("a1", "data", "shop_data", "f.tar.gz", LOCAL, undefined, "stop")).toContain("docker stop -t 30");
  });
});

describe("restoring a volume stops the containers that mount it for the overwrite", () => {
  const fs = jest.requireActual("node:fs") as typeof import("node:fs");
  const os = jest.requireActual("node:os") as typeof import("node:os");
  const path = jest.requireActual("node:path") as typeof import("node:path");
  const { buildVolumeRestoreScript: restoreScript } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
  const RID = "r0123456789abcdef";
  /** The restore with its download replaced by a ready archive, run against a docker that lists `running`, answers `tar -tf` with
   *  `listing` (empty = an empty archive, refused before the wipe) and refuses to start the ids in `failStart`. */
  const restore = (o: { listing: string; failStart?: string[] }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbr-"));
    const refuse = (o.failStart ?? []).map((c) => `[ "$1 $2" = "start ${c}" ] && exit 1`).join("\n");
    fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${dir}/log"\n${refuse}\n[ "$1" = ps ] && printf 'c1\\n'\ncase "$*" in *"tar -tf"*) printf '%s' "${o.listing}" ;; esac\nexit 0\n`, { mode: 0o755 });
    installFlockStandIn(dir); // flock(1) for the volume lock (macOS ships none)
    const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID).replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: path.join(dir, "q") }, encoding: "utf8" });
    const log = fs.existsSync(path.join(dir, "log")) ? fs.readFileSync(path.join(dir, "log"), "utf8").split("\n").filter(Boolean) : [];
    return { code: r.status, log, markers: fs.existsSync(path.join(dir, "q")) ? fs.readdirSync(path.join(dir, "q")).filter((f) => f.endsWith(".ids")) : [] };
  };

  it("fetches the backup first, then stops, and starts the containers again after a restore that failed (its own exit code kept)", () => {
    const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID);
    expect(script.indexOf('gunzip > "$TMP"')).toBeLessThan(script.indexOf("docker stop -t 30"));
    const r = restore({ listing: "" }); // an empty archive: refused before the wipe
    expect(r.code).toBe(72);
    expect(r.log.indexOf("stop -t 30 c1")).toBeGreaterThan(-1);
    expect(r.log.indexOf("start c1")).toBeGreaterThan(r.log.indexOf("stop -t 30 c1"));
    expect(r.markers).toEqual([]);
  });

  it("a failed restore whose container also does not start keeps its own code (never 'restored'), and its marker for the next run", () => {
    const r = restore({ listing: "", failStart: ["c1"] });
    expect(r.code).toBe(72);
    expect(r.markers).toEqual([`shop_data.${RID}.ids`]);
  });

  it("a long overwrite keeps its marker fresh, so a backup's stale scan never takes the running restore for an interrupted one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbk-"));
    // the extract takes 1.5 s; the docker stand-in notes whether the marker was touched after the extract began
    fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${dir}/log"\n[ "$1" = ps ] && printf 'c1\\n'\ncase "$*" in *"tar -tf"*) printf './a' ;; *"tar -xf"*) touch "${dir}/ref"; python3 -c 'import fcntl,sys; f=open(sys.argv[1],"a")\ntry:\n  fcntl.flock(f, fcntl.LOCK_SH | fcntl.LOCK_NB); print("LOCK_FREE")\nexcept BlockingIOError:\n  print("LOCK_HELD")' "${dir}/q/shop_data.lock" >> "${dir}/log"; sleep 1.5; for f in "${dir}"/q/*.ids; do [ "$f" -nt "${dir}/ref" ] && echo FRESH >> "${dir}/log"; done ;; esac\nexit 0\n`, { mode: 0o755 });
    installFlockStandIn(dir); // flock(1) for the volume lock (macOS ships none)
    const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID).replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: path.join(dir, "q"), TUGRA_QUIESCE_KEEP_S: "0.3" }, encoding: "utf8", timeout: 20_000 });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "log"), "utf8")).toContain("FRESH");
    expect(fs.readFileSync(path.join(dir, "log"), "utf8")).toContain("LOCK_HELD"); // a backup could not take the volume during the overwrite
    expect(fs.readdirSync(path.join(dir, "q")).filter((f) => f.endsWith(".ids"))).toEqual([]); // done: the marker is gone and the loop with it
  });

  it("the staged archive is removed even when stopping the containers fails; a clustered app's containers are not stopped", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbt-"));
    const tmp = path.join(dir, "tmp");
    fs.mkdirSync(tmp);
    fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\n[ "$1" = ps ] && printf 'c1\\n'\n[ "$1" = stop ] && exit 1\nexit 0\n`, { mode: 0o755 });
    installFlockStandIn(dir); // flock(1) for the volume lock (macOS ships none)
    // the staging file at a known path (mktemp ignores TMPDIR on some systems)
    const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID)
      .replace("TMP=$(mktemp)", `TMP="${tmp}/stage"`)
      .replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: path.join(dir, "q") }, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain("tar -xf"); // it stopped before the overwrite
    expect(fs.readdirSync(tmp)).toEqual([]);
    const swarm = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID, { stopContainers: false });
    expect(swarm).not.toContain("docker stop");
    expect(swarm).not.toContain("tugra_quiesce_back");
  });

  it("an overwrite whose rollback also failed (70) leaves the app stopped over the volume, and drops the marker so no scan starts it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vb70-"));
    fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${dir}/log"\n[ "$1" = ps ] && printf 'c1\\n'\ncase "$*" in *"tar -tf"*) printf './a' ;; *"tar -xf"*) exit 1 ;; *"cp -a /src/. /data/"*) exit 1 ;; esac\nexit 0\n`, { mode: 0o755 });
    installFlockStandIn(dir); // flock(1) for the volume lock (macOS ships none)
    const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID).replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: path.join(dir, "q") }, encoding: "utf8" });
    expect(r.status).toBe(70);
    expect(r.stdout).toContain("TUGRA_QUIESCE left stopped");
    expect(fs.readFileSync(path.join(dir, "log"), "utf8")).not.toContain("start c1");
    expect(fs.readdirSync(path.join(dir, "q")).filter((f) => f.endsWith(".ids"))).toEqual([]);
  });

  it("the marker loop ends when the restore's shell alone is killed (it never keeps a dead restore's marker fresh)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbl-"));
    const m = path.join(dir, "m.ids");
    fs.writeFileSync(m, "c1\n");
    const loop = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID)
      .split("\n")
      .find((l) => l.includes("while sleep"))!
      .split(`"\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/shop_data.${RID}.ids`)
      .join(`'${m}'`);
    const child = spawn("bash", ["-c", `${loop}\nsleep 30`], { env: { PATH: "/usr/bin:/bin", TUGRA_QUIESCE_KEEP_S: "0.2" }, stdio: "ignore" });
    await new Promise((res) => setTimeout(res, 700));
    child.kill("SIGKILL"); // the shell only, not its group
    await new Promise((res) => setTimeout(res, 500));
    const at = fs.statSync(m).mtimeMs;
    await new Promise((res) => setTimeout(res, 800));
    expect(fs.statSync(m).mtimeMs).toBe(at); // nobody touches it any more
  });

  describe("one backup or restore of a volume at a time (a host lock)", () => {
    /** The lock line of `script` run in bash while another process holds the volume's lock (exclusive, or shared) for `holdS` seconds. */
    const underLock = (script: string, holdS: number, shared = false) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbl-"));
      installFlockStandIn(dir);
      const q = path.join(dir, "q");
      fs.mkdirSync(q);
      const lock = path.join(q, "shop_data.lock");
      const holder = spawn("python3", ["-c", `import fcntl,time; f=open(${JSON.stringify(lock)},"a"); fcntl.flock(f, fcntl.${shared ? "LOCK_SH" : "LOCK_EX"}); print("held", flush=True); time.sleep(${holdS})`], { stdio: ["ignore", "pipe", "ignore"] });
      return new Promise<{ code: number | null; out: string; ms: number }>((resolve) => {
        holder.stdout.once("data", () => {
          const lines = script.split("\n").filter((l) => l.includes("command -v flock"));
          if (lines.length !== 1) throw new Error(`expected the script's one lock line, found ${lines.length}`);
          const t0 = Date.now();
          const r = spawnSync("bash", ["-c", `set -e\n${lines.join("\n")}\necho GOT`], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: q }, encoding: "utf8", timeout: 30_000 });
          holder.kill();
          resolve({ code: r.status, out: r.stdout + r.stderr, ms: Date.now() - t0 });
        });
      });
    };
    const LOCAL0 = { type: "LOCAL", encryption: { enabled: false, key: "" } } as never;

    it("a backup that finds a restore of the volume running ends at once with TUGRA_VOLUME_BUSY (it never copies a half-written volume)", async () => {
      const { buildVolumeBackupScript: backup } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
      const r = await underLock(backup("a1", "data", "shop_data", "t.tar.gz", LOCAL0), 5);
      expect(r.code).toBe(76);
      expect(r.out).toContain("TUGRA_VOLUME_BUSY");
      expect(r.out).not.toContain("GOT");
      expect(r.ms).toBeLessThan(3000);
    });

    it("a restore waits for a running backup of the volume and then goes on", async () => {
      const r = await underLock(restoreScript("a1", "data", "shop_data", "t.tar.gz", LOCAL0, RID), 2);
      expect(r.code).toBe(0);
      expect(r.out).toContain("GOT");
      expect(r.ms).toBeGreaterThanOrEqual(2000);
    }, 30_000);

    it("two backups of a volume still run side by side (backups share the lock)", async () => {
      const { buildVolumeBackupScript: backup } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
      const r = await underLock(backup("a1", "data", "shop_data", "t.tar.gz", LOCAL0), 5, true);
      expect(r.code).toBe(0);
      expect(r.out).toContain("GOT");
    });

    it("the lock is free the moment a restore ends, also while its marker loop is still asleep", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbf-"));
      fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\n[ "$1" = ps ] && printf 'c1\\n'\ncase "$*" in *"tar -tf"*) printf './a' ;; esac\nexit 0\n`, { mode: 0o755 });
      installFlockStandIn(dir); // flock(1) for the volume lock (macOS ships none)
      const q = path.join(dir, "q");
      const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", LOCAL0, RID).replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
      const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: q }, encoding: "utf8" });
      expect(r.status).toBe(0);
      const free = spawnSync("python3", ["-c", `import fcntl,sys; f=open(${JSON.stringify(path.join(q, "shop_data.lock"))},"a")\ntry:\n  fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB); print("FREE")\nexcept BlockingIOError:\n  print("HELD")`], { encoding: "utf8" });
      expect(free.stdout.trim()).toBe("FREE");
    });

    it("a server without flock runs as before, unlocked, and says so", () => {
      const { buildVolumeBackupScript: backup } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
      const line = backup("a1", "data", "shop_data", "t.tar.gz", LOCAL0).split("\n").find((l) => l.includes("command -v flock"))!;
      const empty = fs.mkdtempSync(path.join(os.tmpdir(), "vbn-"));
      const r = spawnSync("/bin/bash", ["-c", `${line}\necho GOT`], { env: { PATH: empty }, encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("GOT");
      expect(r.stderr).toContain("flock(1) is not installed");
    });

    it("an import never waits for the volume (its time limit has no room for a wait): it ends with TUGRA_VOLUME_BUSY at once", async () => {
      const { buildVolumeImportScript: imp } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
      const r = await underLock(imp("shop_data", "https://x.example/d.tgz", "rid9", { encrypted: false, key: "", gzip: true }), 5, true);
      expect(r.code).toBe(76);
      expect(r.out).toContain("TUGRA_VOLUME_BUSY");
      expect(r.ms).toBeLessThan(3000);
    });

    it("the restore's wait outlasts the longest backup", () => {
      const { RESTORE_LOCK_WAIT_S: wait } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
      const { BACKUP_TIMEOUT_MS } = jest.requireActual("./volume-backup-runner.service") as typeof import("./volume-backup-runner.service");
      expect(wait * 1000).toBeGreaterThan(BACKUP_TIMEOUT_MS);
    });
  });

  it("a running restore touches its marker well inside the stale age", () => {
    const { QUIESCE_KEEP_S: keep, QUIESCE_STALE_MIN: stale } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
    expect(keep * 3).toBeLessThan(stale * 60);
  });

  it("a restore that succeeded but whose container did not start again ends with 75", () => {
    const ok = restore({ listing: "./a" });
    expect(ok.code).toBe(0);
    expect(ok.log).toContain("start c1");
    expect(restore({ listing: "./a", failStart: ["c1"] }).code).toBe(75);
  });
});

