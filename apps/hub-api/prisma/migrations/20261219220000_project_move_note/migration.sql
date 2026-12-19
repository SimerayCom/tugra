-- The owner's note and "dealt with" mark on a project move (empty for every existing move)
ALTER TABLE "ProjectMove" ADD COLUMN "note" TEXT;
ALTER TABLE "ProjectMove" ADD COLUMN "completedAt" TIMESTAMP(3);
ALTER TABLE "ProjectMove" ADD COLUMN "completedBy" TEXT;
