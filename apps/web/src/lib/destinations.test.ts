import { describe, it, expect } from "vitest";
import { destSummary, destTypeLabel, usableDestinations } from "./destinations";
import type { BackupDestination } from "./types";

const base: BackupDestination = {
  id: "d1", name: "x", type: "S3", teamId: "t1",
  s3Bucket: "my-bucket", s3Region: "us-east-1", s3Endpoint: "s3.amazonaws.com",
  s3Prefix: "tugra", encryptionEnabled: false, hasCredentials: true,
  role: "OWNER", canWrite: true, createdAt: "",
};

describe("destination helpers", () => {
  it("labels destination types", () => {
    expect(destTypeLabel("S3")).toContain("S3");
    expect(destTypeLabel("LOCAL")).toContain("Local");
  });

  it("summarizes an S3 destination with bucket/prefix and encryption flag", () => {
    expect(destSummary(base)).toBe("my-bucket/tugra");
    expect(destSummary({ ...base, encryptionEnabled: true })).toBe("my-bucket/tugra · encrypted");
    expect(destSummary({ ...base, type: "LOCAL" })).toBe("Local disk");
  });
});

describe("SFTP destination helpers", () => {
  const sftp: BackupDestination = { ...base, type: "SFTP", s3Bucket: null, sftpHost: "h.example.com", sftpPort: 22, sftpUsername: "u", sftpPath: "/srv/b" };
  it("is labelled SFTP and summarised as user@host and directory, never as local disk", () => {
    expect(destTypeLabel("SFTP")).toBe("SFTP");
    expect(destSummary(sftp)).toBe("u@h.example.com · /srv/b");
    expect(destSummary({ ...sftp, sftpPort: 2222, encryptionEnabled: true })).toBe("u@h.example.com:2222 · /srv/b · encrypted");
  });
});

describe("usableDestinations", () => {
  const d = (id: string, teamId: string, canWrite: boolean) => ({ id, teamId, canWrite }) as unknown as BackupDestination;
  it("keeps the resource's team and the teams the user manages, drops the rest", () => {
    const all = [d("own", "A", false), d("managed", "B", true), d("other", "C", false)];
    expect(usableDestinations(all, "A").map((x) => x.id)).toEqual(["own", "managed"]);
  });
});
