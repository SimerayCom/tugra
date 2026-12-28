-- A volume backup that stops the app keeps two results: how the copy ended, and whether the app's containers were started again.
-- Additive, every column is empty on older rows. An older hub ignores the columns.
-- Down: DROP INDEX "VolumeBackup_appRestart_idx";
--       ALTER TABLE "VolumeBackup" DROP COLUMN "runId", DROP COLUMN "runServerId", DROP COLUMN "runVolume", DROP COLUMN "copyExitCode", DROP COLUMN "appRestart", DROP COLUMN "restartTriedAt";
ALTER TABLE "VolumeBackup" ADD COLUMN "runId" TEXT;
ALTER TABLE "VolumeBackup" ADD COLUMN "runServerId" TEXT;
ALTER TABLE "VolumeBackup" ADD COLUMN "runVolume" TEXT;
ALTER TABLE "VolumeBackup" ADD COLUMN "copyExitCode" INTEGER;
ALTER TABLE "VolumeBackup" ADD COLUMN "appRestart" TEXT;
ALTER TABLE "VolumeBackup" ADD COLUMN "restartTriedAt" TIMESTAMP(3);
CREATE INDEX "VolumeBackup_appRestart_idx" ON "VolumeBackup"("appRestart");
