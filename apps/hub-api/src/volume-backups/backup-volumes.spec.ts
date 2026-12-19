import { backupVolumesOf } from "./backup-volumes";

const COMPOSE = "services:\n  db:\n    image: postgres:16\n    volumes: [\"pgdata:/var/lib/postgresql/data\"]\n  web:\n    image: app:1\n    volumes: [\"uploads:/app/uploads\", \"shared:/shared\", \"./conf:/conf\"]\nvolumes:\n  pgdata: {}\n  uploads:\n    name: postiz_uploads\n  shared:\n    external: true\n  \"bad key\": {}\n";

describe("backupVolumesOf: what an app's backups cover", () => {
  it("a compose app: its named volumes under their real docker names and first mount path; never an external one, a bind mount or a key that cannot name a folder", () => {
    expect(backupVolumesOf({ id: "a1", source: "COMPOSE", composeFile: COMPOSE, volumes: [] } as never)).toEqual([
      { name: "pgdata", path: "/var/lib/postgresql/data", dockerName: "tugra_a1_pgdata" },
      { name: "uploads", path: "/app/uploads", dockerName: "postiz_uploads" },
    ]);
  });

  it("a plain app: its declared volumes, named as they always were", () => {
    expect(backupVolumesOf({ id: "a1", source: "IMAGE", composeFile: null, volumes: [{ name: "data", path: "/data" }] } as never)).toEqual([
      { name: "data", path: "/data", dockerName: "tugra_appv_a1_data" },
    ]);
    expect(backupVolumesOf({ id: "a1", source: "IMAGE", composeFile: null, volumes: null } as never)).toEqual([]);
  });

  it("a compose app's database dumps are backup items too (dump-<service>), after its volumes; a malformed setting reads as none", () => {
    const dumps = [{ service: "db", dump: "pg_dumpall -U postgres", restore: "psql -U postgres" }];
    const items = backupVolumesOf({ id: "a1", source: "COMPOSE", composeFile: COMPOSE, volumes: [], composeDumps: dumps } as never);
    expect(items.map((v) => v.name)).toEqual(["pgdata", "uploads", "dump-db"]);
    expect(items[2]).toEqual({ name: "dump-db", path: "", dockerName: "", dump: dumps[0] });
    expect(backupVolumesOf({ id: "a1", source: "COMPOSE", composeFile: COMPOSE, volumes: [], composeDumps: [{ service: "db" }] } as never).map((v) => v.name)).toEqual(["pgdata", "uploads"]);
    // a plain app has no dumps, whatever the column holds
    expect(backupVolumesOf({ id: "a1", source: "IMAGE", composeFile: null, volumes: [], composeDumps: dumps } as never)).toEqual([]);
  });
});
