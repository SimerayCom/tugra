import { ImageCarryError, ImageCarryService } from "./image-carry.service";
import { DockerHostsLab, docker, haveDind } from "./testing/docker-hosts-lab";

/**
 * Rows 42, 43 and 45 of the project-move matrix against REAL docker daemons (image-carry/testing/docker-hosts-lab.ts): "s1" is this machine's
 * daemon, "s2" a throwaway docker-in-docker daemon that starts with no image of s1's. The hub's own `ImageCarryService` runs unchanged; its
 * pack (`docker save | gzip | split`), part stat, load (`gunzip | docker load`) and probe scripts run in real bash against the daemons. The agent
 * socket and the hub's relay (one part from one staging directory to the other, size and sha256 checked) are the only stand-ins.
 * Skipped where docker or the `docker:dind` image is missing.
 */
const MOVE = "tugratestmove0000000042";

(haveDind() ? describe : describe.skip)("image carry against real docker daemons", () => {
  const lab = new DockerHostsLab();
  let svc: ImageCarryService;
  /** A throwaway image on s1 and the Tugra-owned local tag its id names (what a takeover keeps). */
  const localImage = (name: string, marker: string): { ref: string; id: string; src: string } => {
    const src = `tugra-test-carry-${name}:1`;
    const id = lab.build(src, marker);
    const ref = `localhost/tugra-exact/app-tugra-test-${name}:${id.slice(7, 19)}`;
    lab.tag(null, src, ref);
    return { ref, id, src };
  };
  const input = (ref: string, idx = 700) => ({ moveId: MOVE, idx, srcServerId: "s1", dstServerId: "s2", ref });

  beforeAll(async () => {
    await lab.start();
    svc = new ImageCarryService({ sendCommand: lab.sendCommand } as never, lab.transfers as never);
    svc.busyWaitMs = 0;
    svc.retryBackoffMs = 0;
  }, 240_000);
  afterAll(() => lab.stop(), 120_000);

  describe("row 42: a localhost/tugra-exact image travels by its exact id", () => {
    it("is saved on s1, relayed in parts, loaded on s2 under the same tag, and s2 reports the SAME id; nothing is left staged; a second carry finds it there", async () => {
      const a = localImage("a", "carried-a");
      expect(lab.idOf(lab.dindHost, a.ref)).toBeNull(); // s2 has never seen it
      const r = await svc.ensureOnTarget(input(a.ref));
      expect(r).toMatchObject({ transferred: true, imageId: a.id });
      expect(lab.idOf(lab.dindHost, a.ref)).toBe(a.id);
      // the image on s2 is the image of s1: it runs and holds what s1's holds
      expect(docker(lab.dindHost, ["run", "--rm", "--entrypoint", "cat", a.ref, "/marker"]).stdout.trim()).toBe("carried-a");
      expect(lab.stagingFiles("s1", MOVE)).toEqual([]);
      expect(lab.stagingFiles("s2", MOVE)).toEqual([]);
      const scripts = lab.scripts.map((s) => s.script).join("\n");
      expect(scripts).toContain("docker save");
      expect(scripts).toContain("docker load");
      expect(await svc.ensureOnTarget(input(a.ref))).toMatchObject({ transferred: false, imageId: a.id });
      expect((await svc.assess("s1", "s2", [a.ref]))[0]).toMatchObject({ state: "present" });
    }, 240_000);
  });

  describe("row 43: an image over the carry limit is refused before anything moves", () => {
    it("with a small limit the real probe's size is over it: the preview says unavailable (too_large), the carry throws, s1 packs nothing and s2 gets nothing; the default limit carries it", async () => {
      const c = localImage("c", "too-big-c");
      const small = new ImageCarryService({ sendCommand: lab.sendCommand } as never, lab.transfers as never);
      small.maxImageBytes = 1000; // the image is megabytes
      const before = lab.scripts.length;
      expect((await small.assess("s1", "s2", [c.ref]))[0]).toMatchObject({ state: "unavailable", reason: "too_large" });
      const err = await small.ensureOnTarget(input(c.ref, 701)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ImageCarryError);
      expect((err as ImageCarryError).reason).toBe("too_large");
      expect((err as ImageCarryError).message).toContain("bytes a move carries");
      expect(lab.scripts.slice(before).some((s) => s.script.includes("docker save") || s.script.includes("docker load"))).toBe(false);
      expect(lab.stagingFiles("s1", MOVE)).toEqual([]);
      expect(lab.idOf(lab.dindHost, c.ref)).toBeNull();
      // the same image under the default limit travels
      expect(await svc.ensureOnTarget(input(c.ref, 701))).toMatchObject({ transferred: true, imageId: c.id });
      expect(lab.idOf(lab.dindHost, c.ref)).toBe(c.id);
    }, 240_000);
  });

  describe("row 45: a different image already under the tag on the target is never overwritten", () => {
    it("the real probes see two ids, the carry stops with id_mismatch before packing, and s2 still holds ITS image under the tag", async () => {
      const d = localImage("d", "source-d");
      const other = lab.build("tugra-test-carry-other:1", "someone-elses-image");
      lab.loadIntoS2("tugra-test-carry-other:1");
      lab.tag(lab.dindHost, "tugra-test-carry-other:1", d.ref); // on s2 the tag names another image
      expect(lab.idOf(lab.dindHost, d.ref)).toBe(other);
      expect(other).not.toBe(d.id);
      const before = lab.scripts.length;
      const err = await svc.ensureOnTarget(input(d.ref, 702)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ImageCarryError);
      expect((err as ImageCarryError).reason).toBe("id_mismatch");
      expect((err as ImageCarryError).message).toContain("already holds a different image");
      expect(lab.scripts.slice(before).some((s) => s.script.includes("docker save") || s.script.includes("docker load"))).toBe(false);
      expect(lab.idOf(lab.dindHost, d.ref)).toBe(other); // untouched
      expect(docker(lab.dindHost, ["run", "--rm", "--entrypoint", "cat", d.ref, "/marker"]).stdout.trim()).toBe("someone-elses-image");
      expect((await svc.assess("s1", "s2", [d.ref]))[0]).toMatchObject({ state: "unavailable", reason: "id_mismatch" });
    }, 240_000);
  });
});
