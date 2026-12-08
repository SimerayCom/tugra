import { classifyStorageFailure, isRetryableStorageFailure } from "./storage-failure";

describe("classifyStorageFailure", () => {
  it.each([
    ["An error occurred (QuotaExceeded) when calling the PutObject operation: storage quota exceeded", "quota"],
    ["upload failed: 403 storage_cap_exceeded", "quota"],
    ["HTTP 507 Insufficient Storage", "quota"],
    ["EntityTooLarge: your proposed upload exceeds the maximum allowed size", "quota"],
    ["An error occurred (AccessDenied) when calling the PutObject operation", "refused"],
    ["The request signature we calculated does not match: SignatureDoesNotMatch", "refused"],
    ["NoSuchBucket: the specified bucket does not exist", "refused"],
    ["curl: (28) Operation timed out after 900000 milliseconds", "timeout"],
    ["command timed out", "timeout"],
    ["curl: (6) Could not resolve host: s3.example.test", "unreachable"],
    ["curl: (56) Recv failure: Connection reset by peer", "unreachable"],
    ["502 Bad Gateway", "unreachable"],
    ["agent disconnected", "agent"],
    ["pg_dump: error: could not write: No space left on device", "disk"],
    ["pg_dump: error: connection to server failed", "other"],
    ["", "other"],
  ])("%s -> %s", (tail, kind) => {
    expect(classifyStorageFailure(tail)).toBe(kind);
  });

  it("a quota failure wins over the 403 that most storages answer it with; a missing tail is `other`", () => {
    expect(classifyStorageFailure("403 Forbidden: QuotaExceeded")).toBe("quota");
    expect(classifyStorageFailure(null)).toBe("other");
  });

  it("only what waiting can heal is retried", () => {
    expect(["quota", "refused", "agent", "disk"].some((k) => isRetryableStorageFailure(k as never))).toBe(false);
    expect(["timeout", "unreachable", "other"].every((k) => isRetryableStorageFailure(k as never))).toBe(true);
  });
});
