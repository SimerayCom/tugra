-- The outage alert a monitor's recovery follows once that alert has been handed to every channel (its pending marker is cleared).
ALTER TABLE "Monitor" ADD COLUMN "lastOutage" JSONB;
