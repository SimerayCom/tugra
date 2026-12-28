-- The servers a monitor is also checked from, and what each of them saw last.
-- Additive. An older hub ignores the table and checks from itself alone, as before.
-- Down: DROP TABLE "MonitorPoint";
CREATE TABLE "MonitorPoint" (
    "monitorId" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'unknown',
    "reason" TEXT,
    "ms" INTEGER NOT NULL DEFAULT 0,
    "msg" TEXT,
    "checkedAt" TIMESTAMP(3),

    CONSTRAINT "MonitorPoint_pkey" PRIMARY KEY ("monitorId","serverId")
);
CREATE INDEX "MonitorPoint_serverId_idx" ON "MonitorPoint"("serverId");
ALTER TABLE "MonitorPoint" ADD CONSTRAINT "MonitorPoint_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MonitorPoint" ADD CONSTRAINT "MonitorPoint_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;
