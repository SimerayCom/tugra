-- Protect a server from fleet-wide operations (bulk commands, fleet OS updates, automatic cleanup, agent rollouts). Additive with a false
-- default: every existing server takes part in them exactly as before. Down: ALTER TABLE "Server" DROP COLUMN "bulkProtected";
ALTER TABLE "Server" ADD COLUMN "bulkProtected" BOOLEAN NOT NULL DEFAULT false;
