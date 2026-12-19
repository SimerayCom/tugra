-- The content check of an object migration bucket: objects sampled and read on both sides, and how many hashed differently.
ALTER TABLE "ObjectMigrationBucket" ADD COLUMN "sampleChecked" INTEGER;
ALTER TABLE "ObjectMigrationBucket" ADD COLUMN "sampleMismatched" INTEGER;
