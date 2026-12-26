-- The optional full content check of an object migration: every object read on both sides after the final pass, as counts.
-- Additive (nullable, or with a default): an older hub never reads the columns.
-- Down: ALTER TABLE "ObjectMigrationBucket" DROP COLUMN "contentStatus", DROP COLUMN "contentChecked", DROP COLUMN "contentMismatched", DROP COLUMN "contentUnread", DROP COLUMN "contentFinishedAt", DROP COLUMN "contentDiffers";
ALTER TABLE "ObjectMigrationBucket"
    ADD COLUMN "contentStatus" TEXT,
    ADD COLUMN "contentChecked" BIGINT,
    ADD COLUMN "contentMismatched" BIGINT,
    ADD COLUMN "contentUnread" BIGINT,
    ADD COLUMN "contentFinishedAt" TIMESTAMP(3),
    ADD COLUMN "contentDiffers" BOOLEAN NOT NULL DEFAULT false;
