-- A server's own build cache and journal limits for a cleanup. Additive and nullable: NULL keeps the defaults (10 GB, 500 MB), as before.
-- Down: ALTER TABLE "Server" DROP COLUMN "cleanupCacheKeepGb", DROP COLUMN "cleanupJournalKeepMb";
ALTER TABLE "Server" ADD COLUMN "cleanupCacheKeepGb" INTEGER, ADD COLUMN "cleanupJournalKeepMb" INTEGER;
