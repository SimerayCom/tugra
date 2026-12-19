-- The traffic windows the hub has counted, by the agent's window id: a resent window is not counted twice.
CREATE TABLE "TrafficWindowReceipt" (
    "serverId" TEXT NOT NULL,
    "windowId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrafficWindowReceipt_pkey" PRIMARY KEY ("serverId","windowId")
);

CREATE INDEX "TrafficWindowReceipt_receivedAt_idx" ON "TrafficWindowReceipt"("receivedAt");
