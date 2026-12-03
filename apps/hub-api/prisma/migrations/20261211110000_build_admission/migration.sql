-- AlterTable
ALTER TABLE "Deployment" ADD COLUMN "buildPeakBytes" DOUBLE PRECISION;
ALTER TABLE "Deployment" ADD COLUMN "imageBytes" DOUBLE PRECISION;
ALTER TABLE "Deployment" ADD COLUMN "waitReason" JSONB;
