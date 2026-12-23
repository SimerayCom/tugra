-- AlterTable
ALTER TABLE "Application" ADD COLUMN     "previewLabels" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "previewTtlHours" INTEGER;
