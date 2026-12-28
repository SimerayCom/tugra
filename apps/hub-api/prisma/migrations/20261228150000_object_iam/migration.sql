-- Object migration: what the last look at (or move of) users and policies found, as names and counts. No secret is stored.
-- Additive. An older hub ignores the column.
-- Down: ALTER TABLE "ObjectMigration" DROP COLUMN "iam";
ALTER TABLE "ObjectMigration" ADD COLUMN "iam" JSONB;
