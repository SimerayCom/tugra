import { execFileSync } from "node:child_process";
import {
  IMAGE_IDX_BASE,
  assertLocalImageRef,
  buildImageLoadScript,
  buildImagePackScript,
  buildImageProbeScript,
  buildImageStagingDropScript,
  idMatchesTag,
  parseImageLoaded,
  parseImagePacked,
  parseImageProbe,
} from "./image-carry-scripts";

const REF = "localhost/tugra-exact/database-ckx1abc:0123456789ab";
const ID = `sha256:0123456789ab${"c".repeat(52)}`;
const MOVE = "cm0abcdefghij0123456789";

describe("image carry scripts: which refs may reach a shell", () => {
  it("accepts only a Tugra-owned local tag", () => {
    expect(assertLocalImageRef(REF)).toBe(REF);
    for (const bad of ["postgres:16", "docker.io/library/postgres:16@sha256:" + "a".repeat(64), "localhost/tugra-exact/database-x:short", `${REF}; rm -rf /`, `${REF} `, "localhost/tugra-exact/other-x:0123456789ab", "$(id)", ""]) {
      expect(() => assertLocalImageRef(bad)).toThrow();
      expect(() => buildImageProbeScript(bad)).toThrow();
      expect(() => buildImagePackScript({ moveId: MOVE, idx: IMAGE_IDX_BASE, ref: bad, partBytes: 1 << 20 })).toThrow();
      expect(() => buildImageLoadScript({ moveId: MOVE, idx: IMAGE_IDX_BASE, ref: bad, parts: 1 })).toThrow();
    }
  });

  it("the tag names the first twelve hex digits of the image id", () => {
    expect(idMatchesTag(ID, REF)).toBe(true);
    expect(idMatchesTag(`sha256:ffffffffffff${"c".repeat(52)}`, REF)).toBe(false);
    expect(idMatchesTag("sha256:0123456789ab", REF)).toBe(false);
  });
});

describe("image carry scripts: probe", () => {
  const s = buildImageProbeScript(REF);
  it("inspects exactly this ref, quoted, and never reads a docker failure as absent", () => {
    expect(s).toContain(`docker image inspect --format '{{.Id}} {{.Size}}' '${REF}'`);
    expect(s).toContain("docker info");
    expect(s).toContain("exit 70");
    expect(s).toContain("exit 71");
    expect(s).toContain("no such image");
  });
  it("is valid shell and holds no credential or relay path", () => {
    expect(() => execFileSync("bash", ["-n"], { input: s })).not.toThrow();
    expect(s).not.toMatch(/TUGRA_HUB|agent-vx|password|token|secret/i);
  });
  it("parses present and absent, exactly one line, strictly", () => {
    expect(parseImageProbe(`TUGRA_IMG PRESENT ${ID} 123456789 2048000\n`)).toEqual({ present: true, id: ID, sizeBytes: 123456789, freeKb: 2048000 });
    expect(parseImageProbe(`TUGRA_IMG PRESENT ${ID} 5 -`)).toEqual({ present: true, id: ID, sizeBytes: 5, freeKb: null });
    expect(parseImageProbe("TUGRA_IMG ABSENT 77")).toEqual({ present: false, freeKb: 77 });
    expect(parseImageProbe("TUGRA_IMG ABSENT -")).toEqual({ present: false, freeKb: null });
    for (const bad of ["", "TUGRA_IMG ABSENT", `TUGRA_IMG PRESENT sha256:short 5 5`, "TUGRA_IMG ABSENT 1\nTUGRA_IMG ABSENT 2", `TUGRA_IMG PRESENT ${ID} -5 1`, "garbage"]) expect(parseImageProbe(bad)).toBeNull();
  });
});

describe("image carry scripts: pack and load", () => {
  const pack = buildImagePackScript({ moveId: MOVE, idx: IMAGE_IDX_BASE + 2, ref: REF, partBytes: 256 * 1024 * 1024 });
  const load = buildImageLoadScript({ moveId: MOVE, idx: IMAGE_IDX_BASE + 2, ref: REF, parts: 3 });

  it("saves exactly the one ref into the staging dir of this image, with checksums, failing when the save fails", () => {
    expect(pack).toContain(`docker save '${REF}' | gzip -1 | split -b 268435456 -d -a 5 - "$D/p."`);
    expect(pack).toContain(`D=/etc/tugra/app-moves/${MOVE}/702`);
    expect(pack).toContain("set -o pipefail");
    expect(pack).toContain("sha256sum p.* > sums");
    expect(pack).toContain("TUGRA_IMG_PACKED parts=$N");
  });
  it("loads the parts in order and prints the id the loaded tag has; refuses another part count", () => {
    expect(load).toContain('cat "$D"/p.* | gunzip | docker load >/dev/null');
    expect(load).toContain(`docker image inspect --format '{{.Id}}' '${REF}'`);
    expect(load).toContain('[ "$N" = "3" ]');
    expect(load).toContain("exit 65");
    expect(load).toContain('echo "TUGRA_IMG_LOADED $ID"');
  });
  it("both are valid shell with nothing secret in them", () => {
    for (const s of [pack, load]) {
      expect(() => execFileSync("bash", ["-n"], { input: s })).not.toThrow();
      expect(s).not.toMatch(/TUGRA_HUB|agent-vx|password|token|secret|docker pull/i);
    }
  });
  it("rejects a bad move id, index, part size and part count before building anything", () => {
    expect(() => buildImagePackScript({ moveId: "../x", idx: 700, ref: REF, partBytes: 1 << 20 })).toThrow();
    expect(() => buildImagePackScript({ moveId: MOVE, idx: 1000, ref: REF, partBytes: 1 << 20 })).toThrow();
    expect(() => buildImagePackScript({ moveId: MOVE, idx: 700, ref: REF, partBytes: 10 })).toThrow();
    expect(() => buildImageLoadScript({ moveId: MOVE, idx: 700, ref: REF, parts: 0 })).toThrow();
  });
  it("parses the markers strictly", () => {
    expect(parseImagePacked("noise\nTUGRA_IMG_PACKED parts=4\n")).toEqual({ parts: 4 });
    expect(parseImagePacked("TUGRA_IMG_PACKED parts=0")).toBeNull();
    expect(parseImagePacked("TUGRA_IMG_PACKED parts=1\nTUGRA_IMG_PACKED parts=2")).toBeNull();
    expect(parseImagePacked("nothing")).toBeNull();
    expect(parseImageLoaded(`TUGRA_IMG_LOADED ${ID}\n`)).toBe(ID);
    expect(parseImageLoaded("TUGRA_IMG_LOADED sha256:abc")).toBeNull();
    expect(parseImageLoaded("")).toBeNull();
  });
  it("the staging drop removes only this image's directory", () => {
    expect(buildImageStagingDropScript(MOVE, 705)).toBe(`rm -rf /etc/tugra/app-moves/${MOVE}/705`);
    expect(() => buildImageStagingDropScript("bad id", 705)).toThrow();
  });
});
