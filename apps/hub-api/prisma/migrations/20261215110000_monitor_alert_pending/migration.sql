-- A monitor alert that was not yet handed to every channel (retried by the next check while the state is unchanged).
ALTER TABLE "Monitor" ADD COLUMN "alertPending" JSONB;
