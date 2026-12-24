-- "Ask first" cleanup mode: the schedule prepares a preview and a person approves it. Existing servers stay automatic.
ALTER TABLE "Server" ADD COLUMN "cleanupAskFirst" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "cleanupPending" JSONB;
