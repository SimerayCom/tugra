-- AlterTable
ALTER TABLE "InstanceSettings" ADD COLUMN "updaterConvergeTarget" TEXT;
ALTER TABLE "InstanceSettings" ADD COLUMN "updaterConvergeAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "InstanceSettings" ADD COLUMN "updaterConvergePhase" TEXT;
ALTER TABLE "InstanceSettings" ADD COLUMN "updaterConvergeReason" TEXT;
ALTER TABLE "InstanceSettings" ADD COLUMN "updaterConvergeNextAt" TIMESTAMP(3);
ALTER TABLE "InstanceSettings" ADD COLUMN "updaterConvergeGen" INTEGER NOT NULL DEFAULT 0;
