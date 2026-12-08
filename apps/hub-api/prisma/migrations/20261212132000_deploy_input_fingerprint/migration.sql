-- AlterTable
ALTER TABLE "Deployment" ADD COLUMN "inputFingerprint" TEXT,
ADD COLUMN "liveAt" TIMESTAMP(3);
