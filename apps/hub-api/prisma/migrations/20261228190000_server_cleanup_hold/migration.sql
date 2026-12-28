-- A cleanup takes the server for a short, renewed time, so that no build starts in the middle of it; and the last one that was put off.
-- Additive, empty on every row. An older hub ignores the columns.
-- Down: ALTER TABLE "Server" DROP COLUMN "cleanupHoldBy", DROP COLUMN "cleanupHoldUntil", DROP COLUMN "cleanupDeferredAt", DROP COLUMN "cleanupDeferredReason";
ALTER TABLE "Server" ADD COLUMN "cleanupHoldBy" TEXT;
ALTER TABLE "Server" ADD COLUMN "cleanupHoldUntil" TIMESTAMP(3);
ALTER TABLE "Server" ADD COLUMN "cleanupDeferredAt" TIMESTAMP(3);
ALTER TABLE "Server" ADD COLUMN "cleanupDeferredReason" TEXT;
