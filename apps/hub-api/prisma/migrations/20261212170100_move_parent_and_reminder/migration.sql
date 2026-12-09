-- AlterTable
ALTER TABLE "AppMove" ADD COLUMN "parentId" TEXT;
ALTER TABLE "ProjectMove" ADD COLUMN "reminderAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "AppMove_parentId_idx" ON "AppMove"("parentId");
