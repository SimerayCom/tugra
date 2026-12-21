import { isMinioServerImage, minioCredentials, minioServices, minioTargetOf, readAppEnv, runsMinio } from "./minio-source";

describe("minioCredentials", () => {
  it("prefers MINIO_ROOT_USER / MINIO_ROOT_PASSWORD, then the legacy and Coolify-generated names", () => {
    expect(minioCredentials({ MINIO_ROOT_USER: "root", MINIO_ROOT_PASSWORD: "pw" })).toEqual({ accessKey: "root", secretKey: "pw" });
    expect(minioCredentials({ MINIO_ACCESS_KEY: "a", MINIO_SECRET_KEY: "s" })).toEqual({ accessKey: "a", secretKey: "s" });
    expect(minioCredentials({ SERVICE_USER_MINIO: "u", SERVICE_PASSWORD_MINIO: "p" })).toEqual({ accessKey: "u", secretKey: "p" });
    expect(minioCredentials({ X_MINIO_ROOT_USER: "xu", X_MINIO_ROOT_PASSWORD: "xp" })).toEqual({ accessKey: "xu", secretKey: "xp" });
  });

  it("Mahzen's own names, which win over MinIO's as they do in Mahzen itself; a MinIO env carried over unchanged still works", () => {
    expect(minioCredentials({ MAHZEN_ROOT_USER: "m", MAHZEN_ROOT_PASSWORD: "mp" })).toEqual({ accessKey: "m", secretKey: "mp" });
    expect(minioCredentials({ MAHZEN_ROOT_USER: "m", MAHZEN_ROOT_PASSWORD: "mp", MINIO_ROOT_USER: "root", MINIO_ROOT_PASSWORD: "pw" })).toEqual({ accessKey: "m", secretKey: "mp" });
    expect(minioCredentials({ MAHZEN_ROOT_USER: "m", MINIO_ROOT_USER: "root", MINIO_ROOT_PASSWORD: "pw" })).toEqual({ accessKey: "root", secretKey: "pw" });
  });

  it("skips a pair whose value is still an unresolved reference and falls through to the next", () => {
    expect(minioCredentials({ MINIO_ROOT_USER: "${SERVICE_USER_MINIO}", MINIO_ROOT_PASSWORD: "$SERVICE_PASSWORD_MINIO", SERVICE_USER_MINIO: "u", SERVICE_PASSWORD_MINIO: "p" })).toEqual({ accessKey: "u", secretKey: "p" });
  });

  it("null when nothing usable (never a half pair, an empty value, a multi-line value or a non-object)", () => {
    expect(minioCredentials({ MINIO_ROOT_USER: "root" })).toBeNull();
    expect(minioCredentials({ MINIO_ROOT_USER: "", MINIO_ROOT_PASSWORD: "pw" })).toBeNull();
    expect(minioCredentials({ MINIO_ROOT_USER: "a\nb", MINIO_ROOT_PASSWORD: "pw" })).toBeNull();
    expect(minioCredentials({ OTHER: "x" })).toBeNull();
    expect(minioCredentials(null)).toBeNull();
  });
});

describe("readAppEnv", () => {
  it("decrypts envEnc, else uses the plain column, and refuses a non-object", () => {
    expect(readAppEnv({ env: {}, envEnc: "enc" }, () => '{"A":"1"}')).toEqual({ A: "1" });
    expect(readAppEnv({ env: { B: "2" }, envEnc: null }, () => "")).toEqual({ B: "2" });
    expect(() => readAppEnv({ env: [], envEnc: null }, () => "")).toThrow();
    expect(() => readAppEnv({ env: {}, envEnc: "x" }, () => "[1]")).toThrow();
    expect(() => readAppEnv({ env: {}, envEnc: "x" }, () => "not json")).toThrow();
  });
});

describe("MinIO app detection", () => {
  it("server images only: not mc, not a console-only image", () => {
    expect(isMinioServerImage("minio/minio:RELEASE.2024")).toBe(true);
    expect(isMinioServerImage("quay.io/minio/minio")).toBe(true);
    expect(isMinioServerImage("ghcr.io/coollabsio/minio:latest")).toBe(true);
    expect(isMinioServerImage("minio/mc")).toBe(false);
    expect(isMinioServerImage("minio/mc:latest")).toBe(false);
    expect(isMinioServerImage("some/minio-console")).toBe(false);
    expect(isMinioServerImage("postgres:16")).toBe(false);
  });

  it("Mahzen in MinIO's place, from any registry, by exact repository name", () => {
    for (const i of ["ghcr.io/simeraycom/mahzen", "ghcr.io/simeraycom/mahzen:0.1.0-beta.1", "GHCR.IO/SimerayCom/Mahzen:latest", "mahzen", "mahzen@sha256:" + "a".repeat(64), "registry.example.com/mirror/mahzen:1"]) expect(isMinioServerImage(i)).toBe(true);
    for (const i of ["ghcr.io/simeraycom/mahzen-console", "ghcr.io/simeraycom/mahzenx:1", "nginx:mahzen", "example/notmahzen"]) expect(isMinioServerImage(i)).toBe(false);
    const adopt = { services: [{ name: "storage", image: "ghcr.io/simeraycom/mahzen:0.1.0" }, { name: "createbuckets", image: "minio/mc" }] };
    expect(minioServices({ source: "COMPOSE", image: null, composeFile: null, composeAdopt: adopt })).toEqual(["storage"]);
    expect(runsMinio({ source: "IMAGE", image: "ghcr.io/simeraycom/mahzen:0.1.0", composeFile: null, composeAdopt: null })).toBe(true);
  });

  it("an IMAGE app, an adopted compose project, and a stored compose file", () => {
    expect(runsMinio({ source: "IMAGE", image: "minio/minio", composeFile: null, composeAdopt: null })).toBe(true);
    expect(runsMinio({ source: "IMAGE", image: "nginx", composeFile: null, composeAdopt: null })).toBe(false);
    const adopt = { services: [{ name: "minio-xcinex", image: "ghcr.io/coollabsio/minio" }, { name: "createbuckets", image: "minio/mc" }] };
    expect(minioServices({ source: "COMPOSE", image: null, composeFile: null, composeAdopt: adopt })).toEqual(["minio-xcinex"]);
    const file = ["services:", "  storage:", "    image: minio/minio:latest", "    command: server /data", "  mc:", "    image: minio/mc", "  web:", "    image: nginx"].join("\n");
    expect(minioServices({ source: "COMPOSE", image: null, composeFile: file, composeAdopt: null })).toEqual(["storage"]);
    expect(runsMinio({ source: "COMPOSE", image: null, composeFile: file, composeAdopt: null })).toBe(true);
    expect(runsMinio({ source: "COMPOSE", image: null, composeFile: "services:\n  web:\n    image: nginx", composeAdopt: null })).toBe(false);
  });

  it("a one-shot setup service on the MinIO build (its own entrypoint) is not a server to back up; the server next to it is", () => {
    const file = [
      "services:",
      "  minio:",
      "    image: 'ghcr.io/coollabsio/minio:RELEASE.2025-10-15T17-29-55Z'",
      "    command: 'server /data --console-address \":9001\"'",
      "  minio-init:",
      "    image: 'ghcr.io/coollabsio/minio:RELEASE.2025-10-15T17-29-55Z'",
      "    entrypoint: \"sh -c \\\"mc mb -p local/app\\\"\"",
      "  app:",
      "    image: nginx",
      "    entrypoint: nginx",
    ].join("\n");
    expect(minioServices({ source: "COMPOSE", image: null, composeFile: file, composeAdopt: null })).toEqual(["minio"]);
    // only the setup service runs the build: nothing to back up
    const onlyInit = ["services:", "  init:", "    image: ghcr.io/coollabsio/minio:RELEASE.2025-10-15T17-29-55Z", "    entrypoint: sh -c 'mc ls'"].join("\n");
    expect(runsMinio({ source: "COMPOSE", image: null, composeFile: onlyInit, composeAdopt: null })).toBe(false);
  });

  it("a server that names its own entrypoint is still the server; a setup service that runs mc is not", () => {
    const file = [
      "services:",
      "  store:",
      "# the bucket store, started by its own entrypoint (a comment at column 0 does not end the service)",
      "    image: minio/minio:RELEASE.2025-04-22T22-12-26Z",
      "    entrypoint: [\"minio\", \"server\", \"/data\"]",
      "    environment:",
      "      MINIO_SERVER_URL: http://store:9000",
      "  shell-store:",
      "    image: minio/minio:RELEASE.2025-04-22T22-12-26Z",
      "    entrypoint: /bin/sh -c 'mkdir -p /data/a && exec minio server /data'",
      "  setup:",
      "    image: minio/minio:RELEASE.2025-04-22T22-12-26Z",
      "    entrypoint: /bin/sh",
      "    command: -c 'mc alias set l http://store:9000 u p && mc mb l/app'",
      "volumes:",
      "  data: {}",
    ].join("\n");
    expect(minioServices({ source: "COMPOSE", image: null, composeFile: file, composeAdopt: null })).toEqual(["store", "shell-store"]);
  });

  it("with no service chosen, a compose target names the stack's one MinIO server (never left to the first running MinIO-image container)", () => {
    const one = ["services:", "  minio:", "    image: minio/minio:latest", "  minio-init:", "    image: minio/minio:latest", "    entrypoint: sh -c 'mc mb -p local/app'"].join("\n");
    expect(minioTargetOf({ id: "ckapp1", source: "COMPOSE", composeAdopt: null, composeFile: one }, null)).toEqual({ kind: "compose", project: "tugra_ckapp1", service: "minio" });
    const two = ["services:", "  a:", "    image: minio/minio:latest", "  b:", "    image: minio/minio:latest"].join("\n");
    expect(minioTargetOf({ id: "ckapp1", source: "COMPOSE", composeAdopt: null, composeFile: two }, null)).toMatchObject({ service: null }); // ambiguous: the owner picks
    expect(minioTargetOf({ id: "ckapp1", source: "COMPOSE", composeAdopt: null, composeFile: one }, "minio-init")).toMatchObject({ service: "minio-init" }); // the owner's choice stands
  });

  it("targets: a compose app by project label (adopted projects keep their name), others by container name", () => {
    expect(minioTargetOf({ id: "ckapp1", source: "COMPOSE", composeAdopt: null }, "storage")).toEqual({ kind: "compose", project: "tugra_ckapp1", service: "storage" });
    expect(minioTargetOf({ id: "ckapp1", source: "IMAGE" }, null)).toEqual({ kind: "container", name: "tugra_ckapp1" });
  });
});
