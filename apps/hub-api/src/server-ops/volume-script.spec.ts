import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { VolumeListError, buildVolumeListScript, buildVolumeRemoveScript, inVolume, packedVolumeList, parseVolumeList, parseVolumeRemove, parseVolumeSizes, volumeDir } from "./volume-script";

const root = (v: string) => `/var/lib/docker/volumes/${v}/_data`;

// The real scripts in a real shell, with a docker that answers from files.
describe("the volume scripts", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-vol-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** `mounts`: what each container's inspect prints for volume names and for sources; `fail`: a docker call that exits 1. */
  function run(script: string, box: { volumes: string[]; devices?: string[]; containers?: string; names?: string[]; sources?: string[]; fail?: string; vols?: string[]; ctrs?: string[]; swarm?: string; services?: string[] }) {
    const put = (f: string, lines: string[] = []) => writeFileSync(join(dir, f), lines.length ? `${lines.join("\n")}\n` : "");
    put("calls");
    put("volumes", box.volumes);
    put("devices", box.devices);
    put("containers", box.containers ? [box.containers] : []);
    put("names", box.names);
    put("sources", box.sources);
    put("vols", box.vols);
    put("ctrs", box.ctrs);
    put("info", [box.swarm ?? "inactive false"]);
    put("services", box.services);
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh
D='${dir}'
echo "$*" >> "$D/calls"
[ -n "\${FAIL:-}" ] && case "$*" in *"$FAIL"*) exit 1;; esac
case "$*" in
  "volume ls -q") cat "$D/volumes";;
  "ps -aq --no-trunc") cat "$D/containers";;
  "volume inspect -f {{.Mountpoint}} "*) echo "/var/lib/docker/volumes/$5/_data";;
  "volume inspect -f {{index .Options"*) cat "$D/devices";;
  "volume inspect -f {\\"n\\""*) cat "$D/vols";;
  "inspect -f {\\"u\\""*) cat "$D/ctrs";;
  "inspect -f "*"println .Name"*) cat "$D/names";;
  "inspect -f "*"println .Source"*) cat "$D/sources";;
  "volume rm "*) echo "$3";;
  "info --format "*) cat "$D/info";;
  "service ls -q") [ -s "$D/services" ] && echo s1 || true;;
  "service inspect "*) cat "$D/services";;
  *) echo "unexpected: $*" >&2; exit 9;;
esac
`,
    );
    chmodSync(join(dir, "docker"), 0o755);
    const r = spawnSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAIL: box.fail ?? "" } });
    return { code: r.status, out: r.stdout, err: r.stderr, removed: /^volume rm /m.test(readFileSync(join(dir, "calls"), "utf8")) };
  }

  it("lists volumes and containers, packed under the agent's output cap", () => {
    const vols = ['{"n":"data","d":"local","c":"2026-12-01T00:00:00Z","m":"/var/lib/docker/volumes/data/_data","o":"","p":"blog","s":""}'];
    const ctrs = ['{"u":"/web","r":true,"p":"blog","v":["data",""],"b":["/var/lib/docker/volumes/data/_data",""]}'];
    const r = run(buildVolumeListScript(), { volumes: ["data"], containers: "c1", vols, ctrs });
    expect(r.code).toBe(0);
    expect(parseVolumeList(gunzipSync(packedVolumeList(r.out)!).toString())).toEqual({
      volumes: [{ name: "data", driver: "local", createdAt: "2026-12-01T00:00:00Z", mountpoint: root("data"), device: "", project: "blog", stack: "" }],
      containers: [{ name: "web", running: true, project: "blog", volumes: ["data"], paths: [root("data")] }],
      services: [],
    });
  });

  it("lists a server with no volume and no container as empty, and fails when Docker does", () => {
    const r = run(buildVolumeListScript(), { volumes: [] });
    expect(parseVolumeList(gunzipSync(packedVolumeList(r.out)!).toString())).toEqual({ volumes: [], containers: [], services: [] });
    expect(run(buildVolumeListScript(), { volumes: [], fail: "volume ls" }).code).toBe(1);
    // an inspect that keeps failing is a failed read, never a list without its volumes or its containers
    for (const fail of ["ps -aq", 'volume inspect -f {"n"', '{"u"', "info --format"]) {
      const f = run(buildVolumeListScript(), { volumes: ["a"], containers: "c1", vols: ['{"n":"a"}'], ctrs: ['{"u":"/c"}'], fail });
      expect([f.code, packedVolumeList(f.out)]).toEqual([1, null]);
    }
  });

  it("reads what the Swarm's services mount on a manager, and says when the server cannot know", () => {
    const services = (box: Partial<Parameters<typeof run>[1]>) => parseVolumeList(gunzipSync(packedVolumeList(run(buildVolumeListScript(), { volumes: ["data"], vols: ['{"n":"data"}'], ...box }).out)!).toString()).services;
    expect(services({ swarm: "active true", services: ["data", "", "/srv/x"] })).toEqual(["data"]);
    expect(services({ swarm: "active true" })).toEqual([]);
    expect(services({ swarm: "active true", services: ["{{.Node.Hostname}}-data"] })).toBeNull();
    expect(services({ swarm: "active false" })).toBeNull();
    expect(services({ swarm: "pending false" })).toBeNull();
  });

  it("a cut or unreadable list is an error, never a shorter list", () => {
    expect(() => parseVolumeList('{"n":"a"}\n')).toThrow(VolumeListError);
    expect(() => parseVolumeList('{"n":"a\nTUGRA_VOLS_END\n')).toThrow(VolumeListError);
    expect(packedVolumeList("")).toBeNull();
    expect(packedVolumeList("TUGRA_VOLS\nH4sI…(truncated)")).toBeNull();
  });

  const rm = (box: Parameters<typeof run>[1], name = "data") => {
    const r = run(buildVolumeRemoveScript(name), box);
    expect(r.code).toBe(0);
    return [parseVolumeRemove(r.out), r.removed];
  };

  it("removes a volume nothing uses, without force", () => {
    expect(rm({ volumes: ["data", "other"], containers: "c1", names: ["other"], sources: [root("other"), "/srv/x"], devices: ["", "/srv/y"] })).toEqual(["removed", true]);
    expect(rm({ volumes: ["data"] })).toEqual(["removed", true]);
    expect(buildVolumeRemoveScript("data")).not.toMatch(/rm\s+(-f|--force)/);
  });

  it("keeps a volume a container mounts, by name or through its directory", () => {
    expect(rm({ volumes: ["data"], containers: "c1", names: ["data"], sources: [root("data")] })).toEqual(["used", false]);
    expect(rm({ volumes: ["data"], containers: "c1", sources: [`${root("data")}/pg`] })).toEqual(["used", false]);
    expect(rm({ volumes: ["data"], containers: "c1", sources: ["/var/lib/docker/volumes/data"] })).toEqual(["used", false]);
  });

  it("keeps a volume another volume is a link to: a database taken over in place runs on it", () => {
    expect(rm({ volumes: ["data", "tugra_dbv_x"], devices: ["", root("data")] })).toEqual(["used", false]);
    expect(rm({ volumes: ["data", "tugra_dbv_x"], devices: ["", root("data")], containers: "c1", names: ["tugra_dbv_x"], sources: [root("tugra_dbv_x")] })).toEqual(["used", false]);
  });

  it("keeps a volume a Swarm service mounts, and every volume where the services are not known", () => {
    expect(rm({ volumes: ["data"], swarm: "active true", services: ["data"] })).toEqual(["used", false]);
    expect(rm({ volumes: ["data"], swarm: "active true", services: ["other"] })).toEqual(["removed", true]);
    expect(rm({ volumes: ["data"], swarm: "active false" })).toEqual(["unsure", false]);
    expect(rm({ volumes: ["data"], swarm: "active true", services: ["other"], fail: "service inspect" })).toEqual(["unsure", false]);
  });

  it("a volume whose name only starts the same is another volume, and a name is never a pattern", () => {
    expect(rm({ volumes: ["data", "data2"], containers: "c1", names: ["data2"], sources: [root("data2")] })).toEqual(["removed", true]);
    expect(rm({ volumes: ["d.ta", "data"], containers: "c1", names: ["data"], sources: [root("data")] }, "d.ta")).toEqual(["removed", true]);
  });

  it.each(["volume ls", "ps -aq", "{{.Mountpoint}}", "index .Options", "println .Name", "println .Source", "info --format"])("keeps the volume when Docker does not answer (%s)", (fail) => {
    expect(rm({ volumes: ["data"], containers: "c1", fail })).toEqual(["unsure", false]);
  });

  it("says when the volume is already gone and when Docker refuses", () => {
    expect(rm({ volumes: ["other"] })).toEqual(["gone", false]);
    expect(rm({ volumes: ["data"], fail: "volume rm" })).toEqual(["failed", true]);
    expect(parseVolumeRemove("")).toBe("failed");
  });

  it("refuses a name that is not a volume's", () => {
    for (const bad of ["", "-f", "a b", "a;id", "$(id)", "a/b", "a\nb"]) expect(() => buildVolumeRemoveScript(bad)).toThrow();
  });

  it("reads sizes and paths", () => {
    expect(parseVolumeSizes("data\t1.5GB\nold\tN/A\nempty\t0B\n\nbad name\t1B\n")).toEqual({ data: 1.5e9, empty: 0 });
    expect(volumeDir(root("a"))).toBe("/var/lib/docker/volumes/a");
    expect(volumeDir("")).toBe("");
    expect(inVolume("", "/x")).toBe(false);
    expect(inVolume("/v/a", "/v/ab")).toBe(false);
    expect(inVolume("/v/a", "/v/a/_data/x")).toBe(true);
  });
});
