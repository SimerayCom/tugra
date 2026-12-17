-- One worker's claim on a notification send (a second worker running the same job waits instead of sending again).
ALTER TABLE "NotificationDelivery" ADD COLUMN "sendingAt" TIMESTAMP(3);

-- Channels that could not take the hub's failing notice: tried again (only them) at the next due check-in.
ALTER TABLE "HubDeadmanConfig" ADD COLUMN "alertRetry" TEXT[] NOT NULL DEFAULT '{}';

-- Rollout dispatch tries in a row whose answer could not be read (bounded).
ALTER TABLE "RolloutTarget" ADD COLUMN "unsureDispatches" INTEGER NOT NULL DEFAULT 0;
