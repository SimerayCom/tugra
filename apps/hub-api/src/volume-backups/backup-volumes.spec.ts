import { backupVolumesOf, composeOptInOf } from "./backup-volumes";

const COMPOSE = "services:\n  db:\n    image: postgres:16\n    volumes: [\"pgdata:/var/lib/postgresql/data\"]\n  web:\n    image: app:1\n    volumes: [\"uploads:/app/uploads\", \"shared:/shared\", \"./conf:/conf\"]\nvolumes:\n  pgdata: {}\n  uploads:\n    name: postiz_uploads\n  shared:\n    external: true\n  \"bad key\": {}\n";

describe("backupVolumesOf: what an app's backups cover", () => {
  it("an existing compose app (no choice made) backs up no volume: the upgrade does not start copying volumes the owner never chose", () => {
    const app = { id: "a1", source: "COMPOSE", composeFile: COMPOSE, volumes: [] } as never;
    expect(backupVolumesOf(app)).toEqual([]);
    expect(backupVolumesOf(app, { composeOptIn: composeOptInOf([]) })).toEqual([]);
  });

  it("a compose app: only the named volumes the owner opted into, under their real docker names and first mount path; never an external one, a bind mount or a key that cannot name a folder", () => {
    const app = { id: "a1", source: "COMPOSE", composeFile: COMPOSE, volumes: [] } as never;
    expect(backupVolumesOf(app, { composeOptIn: new Set(["pgdata"]) })).toEqual([{ name: "pgdata", path: "/var/lib/postgresql/data", dockerName: "tugra_a1_pgdata" }]);
    // every choice at once (used to validate / offer the choices), still without the unsafe ones; a name the file does not declare adds nothing
    expect(backupVolumesOf(app, { composeOptIn: "all" })).toEqual([
      { name: "pgdata", path: "/var/lib/postgresql/data", dockerName: "tugra_a1_pgdata" },
      { name: "uploads", path: "/app/uploads", dockerName: "postiz_uploads" },
    ]);
    expect(backupVolumesOf(app, { composeOptIn: new Set(["shared", "bad key", "gone"]) })).toEqual([]);
  });

  it("the opt-in is the owner's enabled per-volume policies: a disabled one is chosen out", () => {
    const app = { id: "a1", source: "COMPOSE", composeFile: COMPOSE, volumes: [] } as never;
    const opt = composeOptInOf([{ volumeName: "pgdata", enabled: true }, { volumeName: "uploads", enabled: false }]);
    expect(backupVolumesOf(app, { composeOptIn: opt }).map((v) => v.name)).toEqual(["pgdata"]);
  });

  it("a plain app: its declared volumes, named as they always were", () => {
    expect(backupVolumesOf({ id: "a1", source: "IMAGE", composeFile: null, volumes: [{ name: "data", path: "/data" }] } as never)).toEqual([
      { name: "data", path: "/data", dockerName: "tugra_appv_a1_data" },
    ]);
    expect(backupVolumesOf({ id: "a1", source: "IMAGE", composeFile: null, volumes: null } as never)).toEqual([]);
  });

  it("a compose app's database dumps are backup items too (dump-<service>), after its volumes; a malformed setting reads as none", () => {
    const dumps = [{ service: "db", dump: "pg_dumpall -U postgres", restore: "psql -U postgres" }];
    const items = backupVolumesOf({ id: "a1", source: "COMPOSE", composeFile: COMPOSE, volumes: [], composeDumps: dumps } as never, { composeOptIn: "all" });
    expect(items.map((v) => v.name)).toEqual(["pgdata", "uploads", "dump-db"]);
    // the dumps are their own explicit setting: they do not wait for a volume choice
    expect(backupVolumesOf({ id: "a1", source: "COMPOSE", composeFile: COMPOSE, volumes: [], composeDumps: dumps } as never).map((v) => v.name)).toEqual(["dump-db"]);
    expect(items[2]).toEqual({ name: "dump-db", path: "", dockerName: "", dump: dumps[0] });
    expect(backupVolumesOf({ id: "a1", source: "COMPOSE", composeFile: COMPOSE, volumes: [], composeDumps: [{ service: "db" }] } as never, { composeOptIn: "all" }).map((v) => v.name)).toEqual(["pgdata", "uploads"]);
    // a plain app has no dumps, whatever the column holds
    expect(backupVolumesOf({ id: "a1", source: "IMAGE", composeFile: null, volumes: [], composeDumps: dumps } as never)).toEqual([]);
  });
});
