import { buildBackupScript, buildRestoreScript } from "./backup-script";
import { LOCAL_DEST } from "./destination";
import { configReplicaSet, mongoProbeCommand, parseMongoProbe, standaloneConfig } from "./mongo-move";
import type { DbSpec } from "../databases/database-script";

const mongo = (id = "m1"): DbSpec => ({ id, engine: "MONGO", image: "mongo:7", port: 27017, hostPort: null, credentials: { username: "root", password: "mongo-secret-pw", database: "admin" } });

describe("MongoDB move (rows 18 and 19)", () => {
  describe("the restore of a move is the importer's: users merged, the copy's root kept, --drop, the password on no argument", () => {
    const carry = buildRestoreScript(mongo("dst1"), "t.archive.gz", LOCAL_DEST, "src1", { carry: true });
    const plain = buildRestoreScript(mongo("dst1"), "t.archive.gz", LOCAL_DEST, "src1");

    it("a carrying restore restores with --drop, leaves out admin.system.version, and merges the users and roles through a staging database", () => {
      expect(carry).toContain("--archive --drop");
      expect(carry).toContain('--nsExclude "admin.system.version"');
      expect(carry).toContain("tugra_authz");
      expect(carry).toContain("_mergeAuthzCollections");
    });

    it("the password is in the environment of docker exec, never an argument of mongorestore or of the shell", () => {
      expect(carry).not.toContain("--password");
      expect(carry).toContain("TUGRA_DB_PW='mongo-secret-pw' docker exec -i -e TUGRA_DB_PW");
      expect(carry.match(/mongo-secret-pw/g)).toHaveLength(2); // the readiness probe and the restore, each through the environment
    });

    it("waits for mongod and its root user before restoring", () => {
      expect(carry.indexOf("tugra-ready")).toBeLessThan(carry.indexOf("tugra-mongo"));
    });

    it("a restore that does not carry is what it was (the whole archive over the copy with --drop, admin included)", () => {
      expect(plain).toContain("mongorestore --username 'root' --password 'mongo-secret-pw' --authenticationDatabase admin --archive --drop");
      expect(plain).not.toContain("tugra_authz");
    });
  });

  it("the dump is the whole instance as one archive, authenticated against admin", () => {
    const s = buildBackupScript(mongo(), "t.archive.gz", LOCAL_DEST);
    expect(s).toContain("mongodump --username 'root'");
    expect(s).toContain("--authenticationDatabase admin --archive");
    expect(s).not.toContain("--db "); // no database named: every database, admin (the users) included
  });

  describe("the probe", () => {
    it("asks the server for its version and its replica set with the password in the environment", () => {
      const c = mongoProbeCommand("tugra_db_src1", "root", "mongo-secret-pw");
      expect(c).toContain("TUGRA_DB_PW='mongo-secret-pw' docker exec -e TUGRA_DB_PW tugra_db_src1 sh -c");
      expect(c).toContain("hello");
      expect(c).toContain("isMaster"); // Mongo before 4.4.2 has no hello
      expect(c).not.toContain("--password");
    });

    it("reads a standalone, a primary and a secondary; anything else is unknown", () => {
      expect(parseMongoProbe("TUGRA_MONGO 7.0.14 - 0 0\n")).toEqual({ version: "7.0.14", replicaSet: null, members: 0, primary: false });
      expect(parseMongoProbe("noise\nTUGRA_MONGO 6.0.2 rs0 3 1\n")).toEqual({ version: "6.0.2", replicaSet: "rs0", members: 3, primary: true });
      expect(parseMongoProbe("TUGRA_MONGO 6.0.2 rs0 3 0")?.primary).toBe(false);
      expect(parseMongoProbe("MongoServerError: Authentication failed")).toBeNull();
    });
  });

  describe("a replica set becomes a standalone", () => {
    const rs = ["storage:", "  dbPath: /data/db", "", "replication:", "  replSetName: rs0", "  oplogSizeMB: 1024", "", "net:", "  port: 27017", "# trailing comment", ""].join("\n");

    it("finds the set name a config declares", () => {
      expect(configReplicaSet(rs)).toBe("rs0");
      expect(configReplicaSet('replication:\n  replSetName: "prod-set"  # name\n')).toBe("prod-set");
      expect(configReplicaSet("replication: { replSetName: rs1 }\n")).toBe("rs1");
      expect(configReplicaSet("storage:\n  dbPath: /data/db\n")).toBeNull();
      expect(configReplicaSet("replication:\n  oplogSizeMB: 10\n")).toBeNull();
      expect(configReplicaSet(null)).toBeNull();
    });

    it("takes the replication block out and keeps every other line as it was", () => {
      const out = standaloneConfig(rs);
      expect(out.changed).toBe(true);
      expect(out.text).toBe(["storage:", "  dbPath: /data/db", "", "net:", "  port: 27017", "# trailing comment", ""].join("\n"));
      expect(configReplicaSet(out.text)).toBeNull();
    });

    it("a config without a replication block is returned untouched", () => {
      const plain = "storage:\n  dbPath: /data/db\nnet:\n  port: 27017\n";
      expect(standaloneConfig(plain)).toEqual({ text: plain, changed: false });
    });
  });
});
