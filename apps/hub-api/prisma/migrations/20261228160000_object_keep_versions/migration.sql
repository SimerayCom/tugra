-- Object migration: carry the whole history of a versioned or locked bucket. Off unless asked for.
-- Additive. An older hub ignores the columns.
-- Down: ALTER TABLE "ObjectMigration" DROP COLUMN "keepVersions";
--       ALTER TABLE "ObjectMigrationBucket" DROP COLUMN "objectLock", DROP COLUMN "dispatched";
ALTER TABLE "ObjectMigration" ADD COLUMN "keepVersions" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ObjectMigrationBucket" ADD COLUMN "objectLock" TEXT;
ALTER TABLE "ObjectMigrationBucket" ADD COLUMN "dispatched" BOOLEAN NOT NULL DEFAULT false;
-- buckets an earlier release already copied into, also the ones a cancel sent back to PENDING
UPDATE "ObjectMigrationBucket" SET "dispatched" = true WHERE "status" <> 'PENDING' OR "doneObjects" IS NOT NULL;
