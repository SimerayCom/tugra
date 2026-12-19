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
});
