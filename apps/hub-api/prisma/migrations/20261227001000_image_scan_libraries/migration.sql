-- The npm and Python packages of an image and the advisories open for them, next to its system packages.
-- Additive: existing rows are read again by the next pass (null = not read yet), an older hub never looks at the columns.
-- Down: ALTER TABLE "ImageScan" DROP COLUMN "libStatus", DROP COLUMN "libContainerId", DROP COLUMN "libReadAt", DROP COLUMN "libMatchedAt", DROP COLUMN "libPackages", DROP COLUMN "libCount", DROP COLUMN "libCounts", DROP COLUMN "libFindings", DROP COLUMN "libUpdates";
ALTER TABLE "ImageScan"
  ADD COLUMN "libStatus" TEXT,
  ADD COLUMN "libContainerId" TEXT,
  ADD COLUMN "libReadAt" TIMESTAMP(3),
  ADD COLUMN "libMatchedAt" TIMESTAMP(3),
  ADD COLUMN "libPackages" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "libCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "libCounts" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "libFindings" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "libUpdates" JSONB NOT NULL DEFAULT '[]';
