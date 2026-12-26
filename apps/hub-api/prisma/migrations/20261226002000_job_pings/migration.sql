-- Monitors that wait for a ping from a scheduled job. The monitor itself stays a "Monitor" row of a type the previous version knows
-- (METRIC with no server), so a hub that goes back one version still opens its monitor list; what is new lives in this table.
CREATE TABLE "JobPing" (
    "id" TEXT NOT NULL,
    "monitorId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenEnc" TEXT NOT NULL,
    "everySec" INTEGER,
    "cron" TEXT,
    "timezone" TEXT,
    "graceSec" INTEGER NOT NULL,
    "lastPingAt" TIMESTAMP(3),
    "nextExpectedAt" TIMESTAMP(3),
    "lastFailed" BOOLEAN NOT NULL DEFAULT false,
    "watchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JobPing_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "JobPing_monitorId_key" ON "JobPing"("monitorId");
CREATE UNIQUE INDEX "JobPing_tokenHash_key" ON "JobPing"("tokenHash");
ALTER TABLE "JobPing" ADD CONSTRAINT "JobPing_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
