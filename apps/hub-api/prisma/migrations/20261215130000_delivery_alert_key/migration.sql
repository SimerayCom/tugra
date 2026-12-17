-- The alert a notification delivery belongs to (a monitor alert's id): where that alert really went, read back after a hub restart.
ALTER TABLE "NotificationDelivery" ADD COLUMN "alertKey" TEXT;

CREATE INDEX "NotificationDelivery_alertKey_idx" ON "NotificationDelivery"("alertKey");
