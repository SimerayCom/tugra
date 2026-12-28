import { buildCleanupVolumesScript } from "./cleanup-volumes";
import { buildCleanupPreviewScript, buildJournalUsageScript, parseJournalUsage, toCleanupPreview } from "./cleanup-preview";

const ANON = "a".repeat(64);
const output = [
  '{"Type":"Images","TotalCount":"9","Active":"3","Size":"4GB","Reclaimable":"2GB (50%)"}',
  '{"Type":"Build Cache","TotalCount":"40","Active":"0","Size":"25.5GB","Reclaimable":"25.5GB"}',
  "TUGRA_DANGLING",
  "1.5GB",
  "500MB",
].join("\n");
const base = { output, journalOutput: "Archived and active journals take up 1.5G in the file system.", volumes: { state: "listed" as const, total: 1, candidates: [{ name: ANON, createdAt: "2026-12-20T10:00:00Z" }] }, cacheKeepGb: 10, journalKeepMb: 500, now: new Date("2026-12-24T10:00:00Z") };

describe("cleanup preview", () => {
  it("only reads: no command of it removes anything", () => {
    for (const script of [buildCleanupPreviewScript({ volumes: true }), buildJournalUsageScript(), buildCleanupVolumesScript()]) {
      expect(script).not.toMatch(/prune|\brm\b|rmi|vacuum|rotate|docker tag/);
    }
    expect(buildCleanupPreviewScript({ volumes: false })).not.toContain("docker volume");
  });

  it("estimates by kind: dangling images, cache over the limit, anonymous volumes, journal over the limit", () => {
    expect(toCleanupPreview(base)).toEqual({
      preparedAt: "2026-12-24T10:00:00.000Z",
      items: [
        { kind: "images", count: 2, bytes: 2_000_000_000 },
        { kind: "buildCache", count: null, bytes: 15_500_000_000 },
        { kind: "volumes", count: 1, bytes: null },
        { kind: "journal", count: null, bytes: 1.5 * 1024 ** 3 - 500 * 1024 ** 2 },
      ],
      totalBytes: 17_500_000_000 + 1.5 * 1024 ** 3 - 500 * 1024 ** 2,
      cacheKeepGb: 10,
      journalKeepMb: 500,
      volumes: { state: "listed", total: 1, candidates: [{ name: ANON, createdAt: "2026-12-20T10:00:00Z" }] },
    });
  });

  it("an unreadable journal is unknown, not zero; volumes are left out when a cleanup keeps them", () => {
    const p = toCleanupPreview({ ...base, journalOutput: null, volumes: null, cacheKeepGb: null, journalKeepMb: null });
    expect(p.items.map((i) => i.kind)).toEqual(["images", "buildCache", "journal"]);
    expect(p.items[2]!.bytes).toBeNull();
    expect(p).not.toHaveProperty("volumes");
    expect(parseJournalUsage("No journal files were found.")).toBeNull();
    expect(parseJournalUsage("take up 8.0M in the file system.")).toBe(8 * 1024 ** 2);
  });

  it.each(["agent_outdated", "unreadable"] as const)("%s: volumes are not among what goes, and the preview says why", (state) => {
    const p = toCleanupPreview({ ...base, volumes: { state } });
    expect(p.items.map((i) => i.kind)).not.toContain("volumes");
    expect(p.volumes).toEqual({ state, total: 0, candidates: [] });
  });
});
