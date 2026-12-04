import type { DestinationSpec } from "../backups/destination";
import {
  RT,
  RetireInputError,
  buildRetireArchiveScript,
  buildRetireBackupScript,
  buildRetireReadScript,
  buildRetireUndoScript,
  parseRetireBackup,
  parseRetireRow,
  reachedMarker,
  retireObjectName,
  retireStamp,
  type RetireRow,
} from "./retire-scripts";

const UUID = "hap14yfrktu3szwm6r5rugd6";
const TUGRA = "cmwu559ng0883k31cz86yzmi1";
const S3: DestinationSpec = {
  type: "S3",
  s3: { bucket: "b", region: "nbg1", endpoint: "nbg1.example.test", accessKey: "AK", secretKey: "SK", prefix: "team" },
  encryption: { enabled: true, key: "k3y-passphrase" },
};
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const row: RetireRow = {
  id: 7,
  uuid: UUID,
  name: "single-declareall's box",
  ip: "203.0.113.7",
  deleted: false,
  metadata: { os: "ubuntu", note: "it's; drop table servers --" },
  proxy: { type: "TRAEFIK", status: "exited" },
  keyUuid: "k60kmns0inotexx30ssmknw0",
  settings: { force_disabled: false, is_sentinel_enabled: true, is_metrics_enabled: false, is_traffic_analytics_enabled: null, is_auto_security_updates_enabled: true, is_image_scan_enabled: false },
};
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64");

describe("retire scripts", () => {
  it("a stamp and object names are stable and say whether the object is encrypted", () => {
    const stamp = retireStamp(new Date("2026-12-03T09:10:00.123Z"));
    expect(stamp).toBe("20261203T091000Z");
    expect(retireObjectName(stamp, "coolify-db.dump", S3)).toBe("20261203T091000Z-coolify-db.dump.gz.gpg");
    expect(retireObjectName(stamp, "coolify-ssh.tar", { ...S3, encryption: { enabled: false, key: "" } })).toBe("20261203T091000Z-coolify-ssh.tar.gz");
  });

  it("refuses a uuid or server id that is not one, before any SQL is written", () => {
    expect(() => buildRetireReadScript("x'; drop table servers; --")).toThrow(RetireInputError);
    expect(() => buildRetireArchiveScript(UUID, "1; select 1")).toThrow(RetireInputError);
    expect(() => buildRetireUndoScript({ ...row, uuid: "../../etc" })).toThrow(RetireInputError);
  });

  it("reads the row in a read-only transaction and parses exactly one row back", () => {
    const s = buildRetireReadScript(UUID);
    expect(s).toContain("begin transaction read only;");
    expect(s).toContain(`where s.uuid = '${UUID}';`);
    expect(s).toContain("'base64'), E'\\n', '')"); // one marker line, however long the row
    expect(s).not.toMatch(/private_key\b(?!s|_id)/); // the key's uuid is read, never the key
    expect(parseRetireRow(`noise\n${RT.row}${b64(row)}\n`)).toEqual(row);
    expect(parseRetireRow("")).toBeNull();
    expect(parseRetireRow(`${RT.row}${b64(row)}\n${RT.row}${b64(row)}`)).toBeNull();
    expect(parseRetireRow(`${RT.row}not-base64-json`)).toBeNull();
  });

  it("the archive changes one live row or nothing, never deletes, and stops the proxy", () => {
    const s = buildRetireArchiveScript(UUID, TUGRA);
    expect(s).toContain(`where uuid = '${UUID}' and deleted_at is null`);
    expect(s).toContain("raise exception 'tugra: no single live server row'");
    expect(s).toContain("'{\"force_stop\": true}'");
    expect(s).toContain(`'tugra_server_id', '${TUGRA}'`);
    expect(s).toContain("force_disabled = true, is_sentinel_enabled = false, is_metrics_enabled = false");
    expect(s).not.toMatch(/\bdelete\b|deleted_at\s*=/i);
    expect(reachedMarker(`${RT.archived}\n`, RT.archived)).toBe(true);
    expect(reachedMarker("ERROR: tugra: no single live server row", RT.archived)).toBe(false);
  });

  it("the undo puts back name, metadata and proxy through base64 (no text of the row reaches SQL raw) and every flag as it was", () => {
    const s = buildRetireUndoScript(row);
    expect(s).not.toContain("drop table");
    expect(s).not.toContain("single-declareall's box");
    expect(s).toContain(b64(row.metadata));
    expect(s).toContain(b64(row.name));
    expect(s).toContain("force_disabled = false, is_sentinel_enabled = true, is_metrics_enabled = false, is_traffic_analytics_enabled = null");
    expect(s).toContain("where server_id = 7;");
  });

  it("the backup writes both files next to Coolify, uploads them to S3 and reads each one back through the decode chain", () => {
    const s = buildRetireBackupScript("20261203T091000Z", "coolify-retire/cmwx4y9ba6umbo901cbyskycb", S3);
    expect(s).toContain("umask 077");
    expect(s).toContain("pg_dump -U coolify -d coolify -Fc > /root/tugra-backups/coolify-retire/20261203T091000Z/coolify-db.dump");
    expect(s).toContain("tar -C /data/coolify -cf /root/tugra-backups/coolify-retire/20261203T091000Z/coolify-ssh.tar");
    expect(s).toContain("mc --quiet pipe");
    expect(s).toContain("mc cat");
    expect(s.match(/--decrypt/g)?.length).toBe(2);
    expect(() => buildRetireBackupScript("20261203T091000Z", "ns", { ...S3, type: "LOCAL", s3: undefined } as DestinationSpec)).toThrow(RetireInputError);
    expect(() => buildRetireBackupScript("now; rm -rf /", "ns", S3)).toThrow(RetireInputError);
  });

  it("a backup counts only when every file came back from the destination with the sha it was written with", () => {
    const good = [`${RT.file}coolify-db.dump 1200 ${SHA_A}`, `${RT.file}coolify-ssh.tar 10240 ${SHA_B}`, `${RT.verify}coolify-db.dump ${SHA_A}`, `${RT.verify}coolify-ssh.tar ${SHA_B}`].join("\n");
    expect(parseRetireBackup(good)).toEqual({
      ok: true,
      files: [
        { file: "coolify-db.dump", bytes: 1200, sha256: SHA_A, verified: true },
        { file: "coolify-ssh.tar", bytes: 10240, sha256: SHA_B, verified: true },
      ],
    });
    expect(parseRetireBackup(good.replace(`${RT.verify}coolify-ssh.tar ${SHA_B}`, `${RT.verify}coolify-ssh.tar ${SHA_A}`)).ok).toBe(false);
    expect(parseRetireBackup(good.split("\n").slice(0, 3).join("\n")).ok).toBe(false);
    expect(parseRetireBackup(good.replace("1200", "0")).ok).toBe(false);
  });
});
