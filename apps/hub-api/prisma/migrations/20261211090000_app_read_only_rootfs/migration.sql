-- AlterTable
ALTER TABLE "Application" ADD COLUMN "readOnlyRootfs" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Application" ADD COLUMN "writablePaths" TEXT[] DEFAULT ARRAY[]::TEXT[];
