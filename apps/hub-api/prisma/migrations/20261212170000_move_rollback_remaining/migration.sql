-- AlterTable
ALTER TABLE "AppMove" ADD COLUMN "rollbackRemaining" JSONB;
ALTER TABLE "AppMove" ADD COLUMN "archiveReminderAt" TIMESTAMP(3);
