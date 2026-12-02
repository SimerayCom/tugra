import { MOVE_SHA_RE, isGitSourced, moveForwardKeyId, movePrebuildEligible, movePrebuildVersion } from "./move-build";

describe("move-build helpers", () => {
  it("a GIT build and a compose stack cloned from Git are Git-sourced; image and pasted compose are not", () => {
    expect(isGitSourced({ source: "GIT" })).toBe(true);
    expect(isGitSourced({ source: "COMPOSE", composePath: "docker-compose.yml", gitUrl: "https://x/y.git" })).toBe(true);
    expect(isGitSourced({ source: "COMPOSE", composePath: null, gitUrl: null })).toBe(false);
    expect(isGitSourced({ source: "IMAGE" })).toBe(false);
  });

  it("only a plain GIT build on its own deploy server is pre-built", () => {
    expect(movePrebuildEligible({ source: "GIT" })).toBe(true);
    expect(movePrebuildEligible({ source: "GIT", buildServerId: "b" })).toBe(false);
    expect(movePrebuildEligible({ source: "GIT", clusterId: "c" })).toBe(false);
    expect(movePrebuildEligible({ source: "COMPOSE", composePath: "c.yml", gitUrl: "u" })).toBe(false);
    expect(movePrebuildEligible({ source: "IMAGE" })).toBe(false);
  });

  it("the image tag version derives from the move id; only the forward key yields a move id", () => {
    expect(movePrebuildVersion("ckmove1")).toBe("mvckmove1");
    expect(moveForwardKeyId("move:ckmove1")).toBe("ckmove1");
    expect(moveForwardKeyId("move:ckmove1:rb")).toBeNull();
    expect(moveForwardKeyId("rollout:x:y:1")).toBeNull();
    expect(moveForwardKeyId(null)).toBeNull();
  });

  it("accepts only hex SHAs", () => {
    expect(MOVE_SHA_RE.test("0123456789abcdef0123456789abcdef01234567")).toBe(true);
    expect(MOVE_SHA_RE.test("abc12")).toBe(false);
    expect(MOVE_SHA_RE.test("main; reboot")).toBe(false);
  });
});
