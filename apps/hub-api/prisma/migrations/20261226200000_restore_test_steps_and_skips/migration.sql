-- What a restore test did, step by step, and the tests that could not start. Additive: the previous version neither reads nor writes any of it.
-- Down: ALTER TABLE "Restore" DROP COLUMN "steps", DROP COLUMN "checkSummary"; DROP TABLE "RestoreSkip";
ALTER TABLE "Restore" ADD COLUMN "steps" JSONB,
ADD COLUMN "checkSummary" JSONB;

-- CreateTable
CREATE TABLE "RestoreSkip" (
    "id" TEXT NOT NULL,
    "databaseId" TEXT NOT NULL,
    "backupId" TEXT,
    "reason" TEXT NOT NULL,
    "detail" JSONB,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RestoreSkip_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RestoreSkip_databaseId_createdAt_idx" ON "RestoreSkip"("databaseId", "createdAt");

-- AddForeignKey
ALTER TABLE "RestoreSkip" ADD CONSTRAINT "RestoreSkip_databaseId_fkey" FOREIGN KEY ("databaseId") REFERENCES "Database"("id") ON DELETE CASCADE ON UPDATE CASCADE;
