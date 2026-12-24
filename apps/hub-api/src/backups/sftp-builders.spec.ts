/** Every builder that takes a destination, walked with an SFTP one: none may fall through to the server's own disk (that is data loss). */
import { spawnSync } from "node:child_process";
import type { DbSpec } from "../databases/database-script";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import { buildHubBackupScript, buildHubDrillScript } from "../hub-backup/hub-backup-script";
import { applyGlobalsLines } from "../project-moves/pg-globals-script";
import { mainObjectSizeLines } from "../project-moves/xfer-progress";
import { buildComposeDumpRestoreScript, buildComposeDumpScript, buildVolumeBackupScript, buildVolumeDeleteScript, buildVolumeExportUrlScript, buildVolumeRestoreScript } from "../volume-backups/volume-backup-script";
import {
  buildBackupExportUrlScript,
  buildBackupScript,
  buildBackupSizeScript,
  buildDeleteBackupScript,
  buildRestoreScript,
  storedObjectExistsLines,
  storedObjectSourceCmd,
} from "./backup-script";
import { buildBaseBackupScript } from "./base-backup-script";
import { companionObject, companionUploadLines } from "./companion-object";
import type { DestinationSpec } from "./destination";
import { resolveDestinationSpec } from "./destination-resolver";
import { buildPitrSeedScript, buildWalDeleteScript, buildWalObjectListScript, buildWalStageScript } from "./pitr-restore-script";
import { buildWalShipScript } from "./wal-ship-script";

const HOSTKEY = "h".repeat(43);
const sftp = { host: "files.example.com", port: 2222, username: "backup", password: 'p w"d\\x\'y', privateKey: "", path: "tugra/db", hostKey: HOSTKEY };
const dest = (encrypted = true) => ({ type: "SFTP", sftp, encryption: { enabled: encrypted, key: encrypted ? "gpg-pass" : "" } }) as unknown as DestinationSpec;
const db = (engine: DbSpec["engine"]): DbSpec => ({ id: "db1", engine, image: `${engine.toLowerCase()}:1`, port: 5432, hostPort: null, credentials: { username: "u", password: "dbpw", database: "app" } });
const ENGINES: DbSpec["engine"][] = ["POSTGRES", "MYSQL", "MARIADB", "MONGO", "REDIS", "KEYDB", "DRAGONFLY", "CLICKHOUSE"];
const FILE = "2026-01-01.dump.gz.gpg";
const NONCE = "0123456789abcdef";

function scripts(d: DestinationSpec): [string, () => string][] {
  // a volume backup's name says whether it is encrypted
  const vol = d.encryption.enabled ? "v.tar.gz.gpg" : "v.tar.gz";
  return [
    ...ENGINES.map((e): [string, () => string] => [`backup ${e}`, () => buildBackupScript(db(e), FILE, d, NONCE)]),
    ...ENGINES.map((e): [string, () => string] => [`restore ${e}`, () => buildRestoreScript(db(e), FILE, d, "db1")]),
    ["restore cluster", () => buildRestoreScript(db("POSTGRES"), FILE, d, "db1", { format: 1 })],
    ["size", () => buildBackupSizeScript("db1", FILE, d, { cluster: true, nonce: NONCE })],
    ["delete", () => buildDeleteBackupScript("db1", FILE, d)],
    ["stored check", () => storedObjectExistsLines("db1", FILE, d).join("\n")],
    ["stored source", () => storedObjectSourceCmd(d, "db1", FILE)],
    ["companion", () => Object.values(companionObject(d, "db1", FILE, "roles")).join("\n")],
    ["companion upload", () => companionUploadLines(d, "db1", FILE, "roles", "echo x", []).join("\n")],
    ["move globals", () => applyGlobalsLines(db("POSTGRES"), "db1", FILE, d).join("\n")],
    ["move size", () => mainObjectSizeLines(d, "db1", FILE).join("\n")],
    ["volume backup", () => buildVolumeBackupScript("a1", "data", "vol", vol, d, NONCE)],
    ["volume restore", () => buildVolumeRestoreScript("a1", "data", "vol", vol, d, "r1")],
    ["volume delete", () => buildVolumeDeleteScript("a1", "data", vol, d)],
    ["compose dump", () => buildComposeDumpScript("a1", "db", "a1", { service: "db", dump: "pg_dumpall" }, "c.sql.gz", d)],
    ["compose dump restore", () => buildComposeDumpRestoreScript("a1", "db", "a1", { service: "db", restore: "psql" }, "c.sql.gz", d)],
    ["hub backup", () => buildHubBackupScript({ user: "u", db: "d", project: "tugra" }, FILE, d, NONCE)],
    ["hub drill", () => buildHubDrillScript({ project: "tugra" }, FILE, d)],
  ];
}

describe("SFTP destination: every builder", () => {
  it.each(scripts(dest()).map(([name, build]) => [name, build]))("%s talks to the SFTP server, never to the server's own backup directory", (_name, build) => {
    const s = build();
    expect(s).toContain("sftp://files.example.com:2222/");
    expect(s).not.toContain("/etc/tugra/backups");
    expect(s).toContain(`hostpubsha256 = "${HOSTKEY}"`);
  });

  it("the generated scripts parse", () => {
    for (const d of [dest(true), dest(false)]) {
      for (const [name, build] of scripts(d)) {
        const r = spawnSync("bash", ["-n"], { input: build(), encoding: "utf8" });
        expect({ name, stderr: r.stderr }).toEqual({ name, stderr: "" });
      }
    }
  });

  it.each<[string, () => string]>([
    ["base backup", () => buildBaseBackupScript(db("POSTGRES"), "b.tar.gz", dest(), "ts")],
    ["WAL ship", () => buildWalShipScript("db1", ["000000010000000000000001"], dest())],
    ["WAL list", () => buildWalObjectListScript("db1", dest())],
    ["WAL stage", () => buildWalStageScript("db1", "db2", ["000000010000000000000001"], dest())],
    ["PITR seed", () => buildPitrSeedScript({ id: "db2", image: "postgres:17" }, { filename: "b.tar.gz" }, "db1", dest(), "000000010000000000000001")],
    ["WAL delete", () => buildWalDeleteScript("db1", ["000000010000000000000001"], dest())],
    ["export URL", () => buildBackupExportUrlScript("db1", FILE, dest(), "1h")],
    ["volume export URL", () => buildVolumeExportUrlScript("a1", "data", "v.tar.gz", dest(), "1h")],
  ])("%s refuses", (_name, build) => {
    expect(build).toThrow(/SFTP|S3/);
  });
});

// without this an upload straight to the final name would pass everything but the opt-in real-server test
describe("SFTP destination: a backup takes its name only after the pipeline", () => {
  it.each<[string, string, () => string]>([
    ["database", "db1/", () => buildBackupScript(db("MYSQL"), FILE, dest(), NONCE)],
    ["volume", "a1/data/", () => buildVolumeBackupScript("a1", "data", "vol", "v.tar.gz.gpg", dest(), NONCE)],
  ])("%s", (kind, dir, build) => {
    const s = build();
    const name = kind === "database" ? FILE : "v.tar.gz.gpg";
    const upload = s.indexOf(`-T - 'sftp://files.example.com:2222/~/tugra/db/${dir}${name}.part'`);
    const guard = s.indexOf('[ "$__rc" -eq 0 ] || exit "$__rc"', upload);
    const rename = s.indexOf(`-rename "tugra/db/${dir}${name}.part" "tugra/db/${dir}${name}"`);
    expect(upload).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(upload);
    expect(rename).toBeGreaterThan(guard);
    expect(s).not.toContain(`-T - 'sftp://files.example.com:2222/~/tugra/db/${dir}${name}'`);
  });
});

describe("resolveDestinationSpec: an SFTP row", () => {
  const crypto = { decrypt: (v: string) => v.replace(/^enc:/, "") } as unknown as CryptoService;
  const row = { id: "d1", type: "SFTP", encryptionEnabled: false, encryptionKey: null, sftpHost: "h", sftpPort: null, sftpUsername: "u", sftpPassword: "enc:pw", sftpPrivateKey: null, sftpPath: "p", sftpHostKey: HOSTKEY };
  const resolve = (r: unknown) => resolveDestinationSpec({ backupDestination: { findUnique: jest.fn().mockResolvedValue(r) } } as unknown as PrismaService, crypto, "d1");

  it("is SFTP with its decrypted credential, never LOCAL", async () => {
    await expect(resolve(row)).resolves.toMatchObject({ type: "SFTP", sftp: { host: "h", port: 22, username: "u", password: "pw", privateKey: "", path: "p", hostKey: HOSTKEY } });
  });

  it.each(["sftpHost", "sftpUsername", "sftpPath", "sftpHostKey", "sftpPassword"])("without %s it fails closed", async (field) => {
    await expect(resolve({ ...row, [field]: null })).rejects.toMatchObject({ response: { code: "destination_key_missing" } });
  });
});
