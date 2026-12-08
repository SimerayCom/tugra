import { moveImagePull } from "./move-image-pin";

const D = "sha256:" + "a".repeat(64);
const E = "sha256:" + "b".repeat(64);
const img = (over: Record<string, unknown> = {}) => ({ source: "IMAGE", image: "registry.example.com/acme/api:1.4", clusterId: null, ...over });
const live = (over: Record<string, unknown> = {}) => ({ imageDigest: `registry.example.com/acme/api@${D}`, image: "registry.example.com/acme/api:1.4", ...over });

describe("moveImagePull: an IMAGE app moves with the image it runs, not what its tag points at today", () => {
  it("pulls the digest the last good deploy recorded", () => {
    expect(moveImagePull(img(), live())).toBe(`registry.example.com/acme/api@${D}`);
  });

  it("a Docker Hub short name matches its recorded digest", () => {
    expect(moveImagePull(img({ image: "nginx:1.25" }), live({ imageDigest: `nginx@${D}`, image: "nginx:1.25" }))).toBe(`nginx@${D}`);
    expect(moveImagePull(img({ image: "nginx" }), live({ imageDigest: `nginx@${D}`, image: "nginx" }))).toBe(`nginx@${D}`);
  });

  it("nothing recorded: the tag is pulled as before (the plan already warns the image may differ)", () => {
    expect(moveImagePull(img(), null)).toBeNull();
    expect(moveImagePull(img(), live({ imageDigest: null }))).toBeNull();
  });

  it("a digest of another repository (the image was edited after the last deploy) is not used", () => {
    expect(moveImagePull(img(), live({ imageDigest: `registry.example.com/acme/other@${E}` }))).toBeNull();
  });

  it("a digest recorded for another tag is not used (the tag was edited after the last deploy)", () => {
    expect(moveImagePull(img({ image: "registry.example.com/acme/api:2.0" }), live())).toBeNull();
  });

  it("an image already pinned to a digest, or a Tugra-owned local image, needs nothing", () => {
    expect(moveImagePull(img({ image: `registry.example.com/acme/api:1.4@${D}` }), live())).toBeNull();
    expect(moveImagePull(img({ image: "localhost/tugra-exact/app-abc:0123456789ab" }), live())).toBeNull();
  });

  it("only a classic IMAGE app is concerned (GIT builds, compose stacks and swarm services have their own paths)", () => {
    expect(moveImagePull(img({ source: "GIT" }), live())).toBeNull();
    expect(moveImagePull(img({ source: "COMPOSE" }), live())).toBeNull();
    expect(moveImagePull(img({ clusterId: "c1" }), live())).toBeNull();
    expect(moveImagePull(img({ image: null }), live())).toBeNull();
  });

  it("a recorded value that is not a plain digest ref is ignored (it ends up in a shell script)", () => {
    expect(moveImagePull(img(), live({ imageDigest: `registry.example.com/acme/api@${D}; reboot` }))).toBeNull();
    expect(moveImagePull(img(), live({ imageDigest: `registry.example.com/acme/api@sha256:short` }))).toBeNull();
  });
});
