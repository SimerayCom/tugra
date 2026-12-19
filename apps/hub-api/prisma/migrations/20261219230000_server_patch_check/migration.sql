-- The last OS update check of each server (empty until the next check)
ALTER TABLE "Server" ADD COLUMN "patchCheckedAt" TIMESTAMP(3);
ALTER TABLE "Server" ADD COLUMN "patchCount" INTEGER;
ALTER TABLE "Server" ADD COLUMN "patchSecurity" INTEGER;
ALTER TABLE "Server" ADD COLUMN "patchReboot" BOOLEAN;
ALTER TABLE "Server" ADD COLUMN "patchError" TEXT;
