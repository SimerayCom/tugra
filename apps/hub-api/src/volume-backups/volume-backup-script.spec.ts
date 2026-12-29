import {
  buildVolumeBackupScript,
  buildVolumeRestoreScript,
  buildQuiesceRecoverScript,
  VOLUME_NO_SPACE_EXIT,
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
  volumeLockLines,
  containerLockLines,
  VOLUME_BUSY_EXIT,
  VOLUME_LOCK_UNAVAILABLE_EXIT,
  VOLUME_EMPTY_EXIT,
  VOLUME_IN_USE_EXIT,
  VOLUME_MISSING_EXIT,
  parseVolumeEmpty,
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
        // the volume is held (no backup of it runs) before anything is stopped or touched
        ...volumeLockLines("tugra_appv_app1_data", "exclusive"),
        // and the containers that mount it, against a backup of another volume of theirs
        ...containerLockLines("tugra_appv_app1_data", false),
        // the containers that mount the volume stop for the overwrite and start again whatever happens (tested in real bash below)
        'TUGRA_KEEP=""',
        ...quiesceLines("tugra_appv_app1_data", "rid1").map((l) =>
          l === "trap 'TUGRA_RC=$?; tugra_quiesce_back' EXIT"
            ? `trap 'rc=$?; kill "$TUGRA_KEEP" 2>/dev/null || true; rm -f "$TMP" "$TMP.list" 2>/dev/null || true; if [ "$rc" -eq 70 ]; then rm -f "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.rid1.ids; for f in $(find "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}" -maxdepth 1 -name "tugra_appv_app1_data.*.ids" 2>/dev/null); do case "\${f##*/}" in tugra_appv_app1_data.*.*.ids) ;; *) rm -f "$f" ;; esac; done; echo "TUGRA_QUIESCE left stopped"; exit 70; fi; ( tugra_quiesce_back ) || { [ "$rc" -eq 0 ] && exit 75; exit "$rc"; }' EXIT`
            : l,
        ),
        `if [ -f "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.rid1.ids ]; then ( for x in $TUGRA_HELD_FDS; do eval "exec $x>&-"; done; while sleep "\${TUGRA_QUIESCE_KEEP_S:-60}"; do kill -0 $$ 2>/dev/null || exit 0; [ -f "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.rid1.ids ] || exit 0; touch "\${TUGRA_QUIESCE_DIR:-/etc/tugra/volume-backups/.quiesce}"/tugra_appv_app1_data.rid1.ids; done ) >/dev/null 2>&1 </dev/null 9>&- & TUGRA_KEEP=$!; fi`,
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
        ...volumeLockLines("tugra_appv_app1_data", "exclusive"),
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
        ...volumeLockLines("tugra_appv_app1_data", "exclusive"),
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
    expect(sc).toContain("docker ps --filter 'label=com.docker.compose.project=tugra_a1' --filter 'label=com.docker.compose.service=db' --format");
    expect(sc).toMatch(/\[ -n "\$C" \] \|\| \{ echo "TUGRA_DUMP_NO_CONTAINER service=db" >&2; exit 72; \}/);
    expect(sc).toContain(`docker exec "$C" sh -c 'pg_dumpall -U postgres' | ${DUMP_NONEMPTY} | gzip`);
    // the same destination and size handling as a volume item
    expect(sc).toContain("/a1/dump-db/t.dump.gz");
    expect(sc.indexOf("docker ps --filter")).toBeLessThan(sc.indexOf("docker exec"));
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
  const { quiesceLines, buildQuiesceForgetScript, buildQuiesceRecoverScript, parseQuiesce, buildVolumeBackupScript: buildBackup } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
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

  it("a copy that fails and a container that does not start are two results: the copy's own code is kept beside exit 75", () => {
    const both = run("c1\n", true, { failStart: ["c1"], script: ["set -e", ...quiesceLines("shop_data", RUN), "exit 2"].join("\n") });
    expect(both.code).toBe(75);
    expect(parseQuiesce(both.out)).toMatchObject({ stopped: 1, copyExitCode: 2 });
    const stored = run("c1\n", true, { failStart: ["c1"] });
    expect(stored.code).toBe(75);
    expect(parseQuiesce(stored.out).copyExitCode).toBe(0);
    const copyOnly = run("c1\n", true, { script: ["set -e", ...quiesceLines("shop_data", RUN), "exit 2"].join("\n") });
    expect(copyOnly.code).toBe(2);
    expect(parseQuiesce(copyOnly.out).copyExitCode).toBe(2);
  });

  it("the recovery says which run it settled, up or not; one whose containers are to be left alone is forgotten and nothing is started", () => {
    const kill = () => run("c1\n", true, { script: ["set -e", ...quiesceLines("shop_data", RUN), "trap - EXIT", "kill -9 $$"].join("\n") });
    const killed = kill();
    const down = run("", true, { dir: killed.dir, failStart: ["c1"], script: buildQuiesceRecoverScript("shop_data", RUN) });
    expect([...parseQuiesce(down.out).recovered]).toEqual([[RUN, false]]);
    const up = run("", true, { dir: killed.dir, script: buildQuiesceRecoverScript("shop_data", RUN) });
    expect([...parseQuiesce(up.out).recovered]).toEqual([[RUN, true]]);
    const other = kill();
    const forgot = run("", true, { dir: other.dir, script: buildQuiesceForgetScript("shop_data", RUN) });
    expect(forgot.code).toBe(0);
    expect(forgot.log).not.toContain("start c1");
    expect(fs.existsSync(path.join(other.qdir, MARKER))).toBe(false);
  });

  it("the recovery only starts containers that are there: one that is gone is never made again", () => {
    const killed = run("c1\n", true, { script: ["set -e", ...quiesceLines("shop_data", RUN), "trap - EXIT", "kill -9 $$"].join("\n") });
    const r = run("", true, { dir: killed.dir, gone: ["c1"], script: buildQuiesceRecoverScript("shop_data", RUN) });
    expect(parseQuiesce(r.out).recovered.get(RUN)).toBe(true);
    expect(r.log).not.toMatch(/^(run|create|compose) /m);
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
    expect(traps[traps.length - 1]).toMatch(/^trap 'TUGRA_RC=\$\?; rm -f .*\.part 2>\/dev\/null \|\| true; tugra_quiesce_back' EXIT$/);
    // and without stop-copy-start the cleanup trap stays as it was
    const plain = buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz.gpg", enc);
    expect(plain).toMatch(/trap 'rm -f [^']*\.part' EXIT/);
    expect(plain).not.toContain("tugra_quiesce_back");
  });

  it("an encrypted LOCAL stop-copy-start run, executed: the copy fails after the `.part` trap is set, and the app is still started again", () => {
    const enc = { type: "LOCAL" as const, encryption: { enabled: true, key: "k" } };
    const full = buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz.gpg", enc, undefined, "stop");
    const lines = full.split("\n");
    const at = lines.findIndex((l) => /^trap 'TUGRA_RC=\$\?; rm -f .*\.part 2>\/dev\/null \|\| true; tugra_quiesce_back' EXIT$/.test(l));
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

describe("volume backup: stopped for a local copy only (quiesce: snapshot)", () => {
  const fs = jest.requireActual("node:fs") as typeof import("node:fs");
  const os = jest.requireActual("node:os") as typeof import("node:os");
  const path = jest.requireActual("node:path") as typeof import("node:path");
  const RUN = "0123456789abcdef";
  const COPY = `tugra_volcopy_${RUN}`;
  const plain = { type: "LOCAL" as const, encryption: { enabled: false, key: "" } };
  /** The real script against a docker that logs what it is asked. `room` is "<need> <free>" in KB; `fail` names the step that fails; the
   *  destination directory is a temp one. */
  const run = (o: { room?: string; fail?: "copy" | "upload" | "start"; dest?: DestinationSpec; leftovers?: Record<string, number> } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbs-"));
    const store = path.join(dir, "store");
    const left = Object.entries(o.leftovers ?? {});
    fs.writeFileSync(
      path.join(dir, "docker"),
      [
        "#!/bin/sh",
        `echo "$*" >> "${dir}/log"`,
        'case "$*" in',
        '  "ps -aq"*) echo helper1 ;;',
        "  ps*) printf 'c1\\nc2\\n' ;;",
        `  "volume ls"*) printf '%s\\n' ${left.map(([n]) => n).join(" ") || "''"} ;;`,
        ...left.map(([n, at]) => `  "volume inspect"*" ${n}") echo ${at} ;;`),
        `  *"df -Pk"*) echo "${o.room ?? "100 99999999"}" ;;`,
        `  *"tar -C /data -cf /copy/volume.tar"*) ${o.fail === "copy" ? "exit 1" : ":"} ;;`,
        `  *"cat /copy/volume.tar") ${o.fail === "upload" ? "exit 1" : "printf TARBYTES"} ;;`,
        `  "start c2") ${o.fail === "start" ? "exit 1" : ":"} ;;`,
        "esac",
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    installFlockStandIn(dir); // a run that stops containers needs the lock
    const script = buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz", o.dest ?? plain, RUN, "snapshot").replaceAll("/etc/tugra/volume-backups/a1", `${store}/a1`);
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:${process.env.PATH}`, TUGRA_QUIESCE_DIR: path.join(dir, "q"), TUGRA_VOL_LOCK_DIR: path.join(dir, "l") }, encoding: "utf8" });
    const log = fs.readFileSync(path.join(dir, "log"), "utf8").split("\n").filter(Boolean);
    const markers = fs.existsSync(path.join(dir, "q")) ? fs.readdirSync(path.join(dir, "q")) : [];
    const at = (part: string) => log.findIndex((l) => l.includes(part));
    return { code: r.status, out: r.stdout + r.stderr, log, markers, at, file: path.join(store, "a1/data/t.tar.gz") };
  };

  it("stops, copies on the server, starts again, and only then uploads from the copy; the copy is removed at the end", () => {
    const r = run();
    expect(r.at("df -Pk")).toBeGreaterThan(-1);
    expect(r.at("df -Pk")).toBeLessThan(r.at("stop -t 30 c1 c2")); // the room is checked with the app still up
    expect(r.at("stop -t 30 c1 c2")).toBeLessThan(r.at("tar -C /data -cf /copy/volume.tar"));
    expect(r.at("tar -C /data -cf /copy/volume.tar")).toBeLessThan(r.at("start c1"));
    expect(r.at("start c2")).toBeLessThan(r.at("cat /copy/volume.tar"));
    expect(r.log.filter((l) => l.startsWith("start "))).toEqual(["start c1", "start c2"]); // once: an app stopped during the upload stays stopped
    expect(r.log.at(-1)).toBe(`volume rm ${COPY}`);
    expect(r.markers).toEqual([]);
    expect(spawnSync("gunzip", ["-c", r.file], { encoding: "utf8" }).stdout).toBe("TARBYTES");
  });

  it("no room for the copy: ends with its own code before anything is stopped", () => {
    for (const room of ["5000000 5500000", "", "100 -"]) {
      const r = run({ room });
      expect(r.code).toBe(VOLUME_NO_SPACE_EXIT);
      expect(r.out).toContain("TUGRA_VOLUME_NO_SPACE");
      expect(r.at("stop -t 30")).toBe(-1);
      expect(r.at("start c1")).toBe(-1);
      expect(r.log.at(-1)).toBe(`volume rm ${COPY}`);
    }
  });

  it("a backup kept on this server needs the room twice (the copy and the archive exist side by side); an uploaded one once", () => {
    const room = "3000000 5000000"; // KB: one copy and the reserve fit, two do not
    expect(run({ room }).code).toBe(VOLUME_NO_SPACE_EXIT);
    const need = (d: DestinationSpec) => buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz", d, RUN, "snapshot").includes("TUGRA_NEED * 2");
    expect([need(plain), need(S3)]).toEqual([true, false]);
  });

  it("what an earlier, killed run left stopped is started even when there is no room for this one's copy", () => {
    const s = buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz", plain, RUN, "snapshot").split("\n");
    const recover = s.flatMap((l, i) => (l.startsWith("for f in $(find ") ? [i] : []));
    expect(recover).toHaveLength(1);
    expect(recover[0]).toBeLessThan(s.findIndex((l) => l.includes("docker volume create")));
  });

  it("a local copy that fails: the app is started again, the copy is removed, nothing is uploaded", () => {
    const r = run({ fail: "copy" });
    expect(r.code).toBe(1);
    expect(r.log.filter((l) => l.startsWith("start "))).toEqual(["start c1", "start c2"]);
    expect(r.at("cat /copy/volume.tar")).toBe(-1);
    expect(r.log.at(-1)).toBe(`volume rm ${COPY}`);
    expect(r.markers).toEqual([]);
  });

  it("an upload that fails is a failed backup and does not touch the app again; the same for an encrypted LOCAL one, whose own clean-up trap keeps this one", () => {
    const r = run({ fail: "upload" });
    expect(r.code).not.toBe(0);
    expect(r.log.filter((l) => l.startsWith("start "))).toEqual(["start c1", "start c2"]);
    expect(r.log.at(-1)).toBe(`volume rm ${COPY}`);
    const enc = buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz.gpg", ENC, RUN, "snapshot").split("\n");
    expect(enc.filter((l) => /^trap .* EXIT$/.test(l)).at(-1)).toMatch(/^trap 'TUGRA_RC=\$\?; rm -f .*\.part 2>\/dev\/null \|\| true; tugra_copy_exit' EXIT$/);
  });

  it("a container that does not start again fails the run (75) and leaves its marker for the hub", () => {
    const r = run({ fail: "start" });
    expect(r.code).toBe(75);
    expect(r.at("cat /copy/volume.tar")).toBe(-1);
    expect(r.markers).toEqual([`shop_data.${RUN}.ids`]);
  });

  it("removes the copies of runs that ended long ago, never a recent one", () => {
    const now = Math.floor(Date.now() / 1000);
    const r = run({ leftovers: { tugra_volcopy_old: now - 3600, tugra_volcopy_new: now - 60 } });
    expect(r.log).toContain("volume rm tugra_volcopy_old");
    expect(r.log).not.toContain("volume rm tugra_volcopy_new");
  });

  it("the hub's recovery of a killed run also removes its copy, and first the helper that may still write to it", () => {
    const lines = buildQuiesceRecoverScript("shop_data", RUN).split("\n");
    expect(lines.at(-2)).toContain(`docker ps -aq --filter volume=${COPY} `);
    expect(lines.at(-2)).toContain('docker rm -f "$c"');
    expect(lines.at(-1)).toBe(`docker volume rm ${COPY} >/dev/null 2>&1 || true`);
  });

  it("the room is measured with file sizes as tar writes them (run for real where the tools allow it)", () => {
    const measure = /sh -c '((?:[^']|'\\'')*df -Pk(?:[^']|'\\'')*)'/.exec(buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz", plain, RUN, "snapshot"))![1].replaceAll("'\\''", "'");
    if (spawnSync("stat", ["-c", "%s", "/"]).status !== 0) return; // BSD stat
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbm-"));
    fs.writeFileSync(path.join(dir, "a b"), "x".repeat(10_240));
    fs.truncateSync(path.join(dir, "a b"), 1024 * 1024); // sparse: counts in full
    const out = spawnSync("sh", ["-c", measure.replace("/data", dir).replace("/copy", dir)], { encoding: "utf8" }).stdout.trim();
    expect(out).toMatch(/^\d+ \d+$/);
    expect(Number(out.split(" ")[0])).toBeGreaterThanOrEqual(1024);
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
    const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID).replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: path.join(dir, "q"), TUGRA_VOL_LOCK_DIR: path.join(dir, "l") }, encoding: "utf8" });
    const log = fs.existsSync(path.join(dir, "log")) ? fs.readFileSync(path.join(dir, "log"), "utf8").split("\n").filter(Boolean) : [];
    return { code: r.status, log, markers: fs.existsSync(path.join(dir, "q")) ? fs.readdirSync(path.join(dir, "q")) : [] };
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
    fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${dir}/log"\n[ "$1" = ps ] && printf 'c1\\n'\ncase "$*" in *"tar -tf"*) printf './a' ;; *"tar -xf"*) touch "${dir}/ref"; sleep 1.5; for f in "${dir}"/q/*.ids; do [ "$f" -nt "${dir}/ref" ] && echo FRESH >> "${dir}/log"; done ;; esac\nexit 0\n`, { mode: 0o755 });
    const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID).replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: path.join(dir, "q"), TUGRA_VOL_LOCK_DIR: path.join(dir, "l"), TUGRA_QUIESCE_KEEP_S: "0.3" }, encoding: "utf8", timeout: 20_000 });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "log"), "utf8")).toContain("FRESH");
    expect(fs.readdirSync(path.join(dir, "q"))).toEqual([]); // done: the marker is gone and the loop with it
  });

  it("the staged archive is removed even when stopping the containers fails; a clustered app's containers are not stopped", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbt-"));
    const tmp = path.join(dir, "tmp");
    fs.mkdirSync(tmp);
    fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\n[ "$1" = ps ] && printf 'c1\\n'\n[ "$1" = stop ] && exit 1\nexit 0\n`, { mode: 0o755 });
    // the staging file at a known path (mktemp ignores TMPDIR on some systems)
    const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID)
      .replace("TMP=$(mktemp)", `TMP="${tmp}/stage"`)
      .replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: path.join(dir, "q"), TUGRA_VOL_LOCK_DIR: path.join(dir, "l") }, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain("tar -xf"); // it stopped before the overwrite
    expect(fs.readdirSync(tmp)).toEqual([]);
    const swarm = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID, { stopContainers: false });
    expect(swarm).not.toContain("docker stop");
    expect(swarm).not.toContain("tugra_quiesce_back");
  });

  it("an overwrite whose rollback also failed (70) leaves the app stopped over the volume, and drops the markers of the volume so nothing starts it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vb70-"));
    // what an earlier backup of this volume left stopped must not be started over the half-written data either; another volume's stays
    fs.mkdirSync(path.join(dir, "q"));
    for (const m of ["shop_data.earlier.ids", "shop_data.old.earlier.ids"]) fs.writeFileSync(path.join(dir, "q", m), "c9\n");
    fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${dir}/log"\n[ "$1" = ps ] && printf 'c1\\n'\ncase "$*" in *"tar -tf"*) printf './a' ;; *"tar -xf"*) exit 1 ;; *"cp -a /src/. /data/"*) exit 1 ;; esac\nexit 0\n`, { mode: 0o755 });
    const script = restoreScript("a1", "data", "shop_data", "t.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } } as never, RID).replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:/usr/bin:/bin`, TUGRA_QUIESCE_DIR: path.join(dir, "q"), TUGRA_VOL_LOCK_DIR: path.join(dir, "l") }, encoding: "utf8" });
    expect(r.status).toBe(70);
    expect(r.stdout).toContain("TUGRA_QUIESCE left stopped");
    expect(fs.readFileSync(path.join(dir, "log"), "utf8")).not.toMatch(/start c[19]/);
    expect(fs.readdirSync(path.join(dir, "q"))).toEqual(["shop_data.old.earlier.ids"]);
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


describe("a backup and a restore of one volume never run at the same time (the host's lock, in real bash)", () => {
  const fs = jest.requireActual("node:fs") as typeof import("node:fs");
  const os = jest.requireActual("node:os") as typeof import("node:os");
  const path = jest.requireActual("node:path") as typeof import("node:path");
  let dir: string;
  let env: NodeJS.ProcessEnv;
  const held: import("node:child_process").ChildProcess[] = [];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vblock-"));
    // one running container; a listing for the restore's check; a tar stream for the backup
    fs.writeFileSync(path.join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${dir}/log"\n[ "$1" = ps ] && printf 'c1\\n'\ncase "$*" in *"tar -tf"*) printf './a' ;; *"-cf"*) printf data ;; esac\nexit 0\n`, { mode: 0o755 });
    installFlockStandIn(dir);
    env = { PATH: `${dir}:${process.env.PATH}`, TUGRA_QUIESCE_DIR: path.join(dir, "q"), TUGRA_VOL_LOCK_DIR: path.join(dir, "locks") };
  });
  afterEach(() => {
    for (const c of held.splice(0)) c.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  /** Another script holding the volume (or dump) until it is killed. */
  const hold = async (name: string, mode: "shared" | "exclusive") => {
    const c = spawn("bash", ["-c", [...volumeLockLines(name, mode), "echo held", "exec sleep 30"].join("\n")], { env, stdio: ["ignore", "pipe", "ignore"] });
    held.push(c);
    await new Promise<void>((r) => c.stdout!.once("data", () => r()));
    return c;
  };
  const bash = (script: string) => spawnSync("bash", ["-c", script], { env, encoding: "utf8" });
  const log = () => (fs.existsSync(path.join(dir, "log")) ? fs.readFileSync(path.join(dir, "log"), "utf8") : "");
  const restore = () => buildVolumeRestoreScript("a1", "data", "shop_data", "t.tar.gz", LOCAL, "r1").replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
  const backup = (quiesce: "none" | "stop" | "snapshot" = "stop") => buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz", LOCAL, "0123456789abcdef", quiesce).replaceAll("/etc/tugra/volume-backups/a1", `${dir}/out`);
  /** The same docker, whose copy of the volume notes its start and end and waits for the file `go` in between. */
  const slowDocker = () => `#!/bin/sh\necho "$*" >> "${dir}/log"\n[ "$1" = ps ] && printf 'c1\\n'\ncase "$*" in *"-C /data -cf -"*) echo COPYING >> "${dir}/log"; n=0; while [ ! -f "${dir}/go" ] && [ $n -lt 200 ]; do sleep 0.05; n=$((n+1)); done; printf data; echo COPIED >> "${dir}/log" ;; esac\nexit 0\n`;
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
    expect(ok()).toBe(true);
  };

  it("a restore while a backup copies the volume: refused before anything is stopped or overwritten", async () => {
    await hold("shop_data", "shared");
    const r = bash(restore());
    expect(r.status).toBe(VOLUME_BUSY_EXIT);
    expect(r.stderr).toContain("TUGRA_VOLUME_BUSY");
    expect(log()).toBe("");
  });

  it("an import while a backup copies the volume is refused too", async () => {
    await hold("shop_data", "shared");
    const r = bash(buildVolumeImportScript("shop_data", "https://x.example/d.tgz", "r2", { encrypted: false, key: "", gzip: true }).replace(/^curl .*$/m, 'printf archive > "$TMP"'));
    expect(r.status).toBe(VOLUME_BUSY_EXIT);
    expect(log()).toBe("");
  });

  it("a backup while a restore overwrites the volume: refused, the app is not stopped or started and no file is written", async () => {
    await hold("shop_data", "exclusive");
    const r = bash(backup());
    expect(r.status).toBe(VOLUME_BUSY_EXIT);
    expect(log()).toBe("");
    expect(fs.existsSync(path.join(dir, "out"))).toBe(false);
  });

  it("two backups of the live volume still overlap, and another volume is not held", async () => {
    if (spawnSync("flock", ["--version"]).status !== 0) return; // the stand-in has no shared mode
    await hold("shop_data", "shared");
    await hold("shop_data.old", "exclusive");
    expect(bash(backup("none")).status).toBe(0);
  });

  it("a backup that stops the app is refused while any other backup of the volume runs: nothing is stopped, started or written", async () => {
    await hold("shop_data", "shared");
    for (const q of ["stop", "snapshot"] as const) {
      const r = bash(backup(q));
      expect(r.status).toBe(VOLUME_BUSY_EXIT);
      expect(r.stderr).toContain("TUGRA_VOLUME_BUSY");
    }
    expect(log()).toBe("");
    expect(fs.existsSync(path.join(dir, "out"))).toBe(false);
  });

  it("two stopping backups at once: the second ends without touching what the first one stopped, and the first starts it only after its copy", async () => {
    // the first one's copy waits for the file `go`
    fs.writeFileSync(path.join(dir, "docker"), slowDocker(), { mode: 0o755 });
    const first = spawn("bash", ["-c", backup("stop")], { env, stdio: "ignore" });
    held.push(first);
    const ended = new Promise<number | null>((r) => first.once("exit", (c) => r(c)));
    await until(() => log().includes("COPYING"));
    const before = log();
    expect(bash(backup("stop")).status).toBe(VOLUME_BUSY_EXIT);
    expect(bash(backup("snapshot")).status).toBe(VOLUME_BUSY_EXIT);
    expect(log()).toBe(before);
    fs.writeFileSync(path.join(dir, "go"), "");
    expect(await ended).toBe(0);
    const lines = log().split("\n").filter(Boolean);
    expect(lines.filter((l) => /^(stop|start) /.test(l))).toEqual(["stop -t 30 c1", "start c1"]);
    expect(lines.indexOf("start c1")).toBeGreaterThan(lines.indexOf("COPIED"));
    // and it holds nothing afterwards
    expect(bash(backup("stop")).status).toBe(0);
  });

  it("a container on two volumes is held for both: a stopping backup or a restore of the other volume is refused, one of an unrelated volume runs", async () => {
    const c = spawn("bash", ["-c", [...volumeLockLines("shop_cache", "exclusive", true), ...containerLockLines("shop_cache", true), "echo held", "exec sleep 30"].join("\n")], { env, stdio: ["ignore", "pipe", "ignore"] });
    held.push(c);
    await new Promise<void>((r) => c.stdout!.once("data", () => r()));
    fs.rmSync(path.join(dir, "log"));
    for (const s of [backup("stop"), backup("snapshot"), restore()]) {
      const r = bash(s);
      expect(r.status).toBe(VOLUME_BUSY_EXIT);
      expect(r.stderr).toContain("TUGRA_VOLUME_BUSY");
    }
    expect(log()).not.toMatch(/^(stop|start|run) /m);
    // a volume no held container mounts
    fs.writeFileSync(path.join(dir, "docker"), fs.readFileSync(path.join(dir, "docker"), "utf8").replace("printf 'c1", "printf 'c7"), { mode: 0o755 });
    expect(bash(backup("stop")).status).toBe(0);
  });

  it("on a server that cannot lock, a stopping backup ends before anything is stopped; a backup of the live volume runs as before", () => {
    // the lock directory cannot be made
    fs.writeFileSync(path.join(dir, "file"), "");
    const noDir = spawnSync("bash", ["-c", backup("stop")], { env: { ...env, TUGRA_VOL_LOCK_DIR: path.join(dir, "file", "locks") }, encoding: "utf8" });
    expect(noDir.status).toBe(VOLUME_LOCK_UNAVAILABLE_EXIT);
    expect(log()).toBe("");
    // flock itself fails (not "held": 1)
    fs.writeFileSync(path.join(dir, "flock"), "#!/bin/sh\nexit 69\n", { mode: 0o755 });
    for (const q of ["stop", "snapshot"] as const) {
      const r = bash(backup(q));
      expect(r.status).toBe(VOLUME_LOCK_UNAVAILABLE_EXIT);
      expect(r.stderr).toContain("TUGRA_VOLUME_LOCK_UNAVAILABLE");
    }
    expect(log()).toBe("");
    expect(bash(backup("none")).status).toBe(0);
  });

  it("a required lock without flock on the host ends the script", () => {
    fs.rmSync(path.join(dir, "flock"), { force: true });
    const r = spawnSync("/bin/bash", ["-c", ["set -e", ...volumeLockLines("shop_data", "exclusive", true), "echo ran"].join("\n")], { env: { ...env, PATH: dir }, encoding: "utf8" });
    expect(r.status).toBe(VOLUME_LOCK_UNAVAILABLE_EXIT);
    expect(r.stdout).not.toContain("ran");
  });

  it("the lock goes with the run that held it, killed or finished: the next one is not kept out", async () => {
    const c = await hold("shop_data", "exclusive");
    const gone = new Promise((r) => c.once("exit", r));
    c.kill("SIGKILL");
    await gone;
    expect(bash(restore()).status).toBe(0);
    // nothing of the finished restore (its marker loop sleeps for a minute) still holds it
    expect(bash(restore()).status).toBe(0);
  });

  it("a dump and its restore exclude each other, per service", async () => {
    const dump = { service: "db", dump: "printf rows", restore: "cat" };
    await hold(".dump.tugra_a1.db", "shared");
    const sc = buildComposeDumpRestoreScript("a1", "dump-db", "tugra_a1", dump, "x.dump.gz", LOCAL).replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf rows > "$TMP"');
    expect(bash(sc).status).toBe(VOLUME_BUSY_EXIT);
    expect(bash(sc.replaceAll(".dump.tugra_a1.db", ".dump.tugra_a1.other")).status).toBe(0);
    expect(buildComposeDumpScript("a1", "dump-db", "tugra_a1", dump, "x.dump.gz", LOCAL)).toContain(volumeLockLines(".dump.tugra_a1.db", "shared")[0]);
  });

  it("a host without flock runs as before", () => {
    const only = { ...env, PATH: dir };
    fs.rmSync(path.join(dir, "flock"), { force: true });
    const r = spawnSync("/bin/bash", ["-c", ["set -e", ...volumeLockLines("shop_data", "exclusive"), "echo ran"].join("\n")], { env: only, encoding: "utf8" });
    expect(r.stdout.trim()).toBe("ran");
  });
});

describe("a volume that is not there, or lost its files, is not backed up (in real bash)", () => {
  const fs = jest.requireActual("node:fs") as typeof import("node:fs");
  const os = jest.requireActual("node:os") as typeof import("node:os");
  const path = jest.requireActual("node:path") as typeof import("node:path");
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vbgone-"));
    installFlockStandIn(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  /** `inspect`: what docker says when the volume is asked for ("" = it exists); `files`: how many files the check finds; `running`: containers on the volume. */
  const run = (script: string, o: { inspect?: string; files?: number; running?: string }) => {
    fs.writeFileSync(
      path.join(dir, "docker"),
      `#!/bin/sh\necho "$*" >> "${dir}/log"\ncase "$*" in\n"volume inspect"*) [ -z "${o.inspect ?? ""}" ] || { echo "${o.inspect ?? ""}" >&2; exit 1; } ;;\n*"find /data"*) echo "  ${o.files ?? 0}" ;;\n"ps -q"*) printf '%s' "${o.running ?? ""}" ;;\n*"tar -tf"*) printf './a' ;;\n*"-cf"*) printf data ;;\nesac\nexit 0\n`,
      { mode: 0o755 },
    );
    const r = spawnSync("bash", ["-c", script.replaceAll("/etc/tugra/volume-backups/a1", `${dir}/out`)], {
      env: { PATH: `${dir}:${process.env.PATH}`, TUGRA_QUIESCE_DIR: path.join(dir, "q"), TUGRA_VOL_LOCK_DIR: path.join(dir, "locks") },
      encoding: "utf8",
    });
    return { code: r.status, out: r.stdout, err: r.stderr, log: fs.readFileSync(path.join(dir, "log"), "utf8") };
  };
  const backup = (expectFiles: boolean) => buildVolumeBackupScript("a1", "data", "shop_data", "t.tar.gz", LOCAL, "0123456789abcdef", "stop", expectFiles);
  const file = () => path.join(dir, "out", "data", "t.tar.gz");

  it("a volume this server does not have: its own exit code, and docker is never asked to run on it (which would create it)", () => {
    const r = run(backup(false), { inspect: "Error response from daemon: get shop_data: no such volume" });
    expect(r.code).toBe(VOLUME_MISSING_EXIT);
    expect(r.err).toContain("TUGRA_VOLUME_MISSING");
    expect(r.log).not.toMatch(/^run /m);
    expect(r.log).not.toMatch(/^stop /m);
    expect(fs.existsSync(file())).toBe(false);
  });

  it("a docker that cannot be asked is a failed run, not a missing volume", () => {
    const r = run(backup(false), { inspect: "Cannot connect to the Docker daemon" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Cannot connect");
    expect(r.log).not.toMatch(/^run /m);
  });

  it("an empty volume whose earlier backups have files: refused before the app is stopped and before anything is written", () => {
    const r = run(backup(true), { files: 0, running: "c1\n" });
    expect(r.code).toBe(VOLUME_EMPTY_EXIT);
    expect(r.err).toContain("TUGRA_VOLUME_EMPTY");
    expect(r.log).not.toMatch(/^stop /m);
    expect(fs.existsSync(file())).toBe(false);
  });

  it("a volume that was always empty is backed up, and the run says so; one with files too", () => {
    const empty = run(backup(false), { files: 0 });
    expect(empty.code).toBe(0);
    expect(parseVolumeEmpty(empty.out)).toBe(true);
    const full = run(backup(true), { files: 1 });
    expect(full.code).toBe(0);
    expect(parseVolumeEmpty(full.out)).toBe(false);
    expect(fs.existsSync(file())).toBe(true);
    expect(parseVolumeEmpty("")).toBeNull();
  });

  it("a clustered app's restore and import are refused while a container runs on the volume, and nothing is overwritten", () => {
    const restore = buildVolumeRestoreScript("a1", "data", "shop_data", "t.tar.gz", LOCAL, "r1", { stopContainers: false }).replace(/^cat \S+ \| gunzip > "\$TMP"$/m, 'printf archive > "$TMP"');
    const imported = buildVolumeImportScript("shop_data", "https://x.example/d.tgz", "r2", { encrypted: false, key: "", gzip: true, refuseInUse: true }).replace(/^curl .*$/m, 'printf archive > "$TMP"');
    for (const s of [restore, imported]) {
      const r = run(s, { running: "c1\n" });
      expect(r.code).toBe(VOLUME_IN_USE_EXIT);
      expect(r.log).not.toMatch(/^(run|stop|volume create) /m);
    }
    expect(run(restore, { running: "" }).code).toBe(0);
  });
});
