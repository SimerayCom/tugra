-- AlterTable
ALTER TABLE "Application" ADD COLUMN "skipUnchangedPush" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "servingDeploymentId" TEXT;

-- AlterTable
ALTER TABLE "Deployment" ADD COLUMN "failureEvidence" TEXT;
