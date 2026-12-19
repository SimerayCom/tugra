-- A compose app's database dumps, taken with its volume backups (volume-backups/compose-dumps.ts).
ALTER TABLE "Application" ADD COLUMN "composeDumps" JSONB;
