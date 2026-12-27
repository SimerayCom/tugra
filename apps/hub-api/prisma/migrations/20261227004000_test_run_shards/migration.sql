-- Test runs: a profile may split its runs into parts. The run that was asked for is one row, each part another that points at it.
-- Down: DELETE FROM "TestRun" WHERE "parentId" IS NOT NULL; ALTER TABLE "TestRun" DROP COLUMN "parentId", DROP COLUMN "shardIndex", DROP COLUMN "shardCount", DROP COLUMN "shardReport"; ALTER TABLE "TestProfile" DROP COLUMN "shards";

-- AlterTable
ALTER TABLE "TestProfile" ADD COLUMN     "shards" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "TestRun" ADD COLUMN     "parentId" TEXT,
ADD COLUMN     "shardCount" INTEGER,
ADD COLUMN     "shardIndex" INTEGER,
ADD COLUMN     "shardReport" JSONB;

-- CreateIndex
CREATE UNIQUE INDEX "TestRun_parentId_shardIndex_key" ON "TestRun"("parentId", "shardIndex");

-- AddForeignKey
ALTER TABLE "TestRun" ADD CONSTRAINT "TestRun_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "TestRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
