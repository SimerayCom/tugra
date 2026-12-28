-- Planned maintenance that holds alerts back, outages somebody can acknowledge, escalation to further channels, several status pages per team.
-- Additive. An older hub ignores the new tables: it alerts during maintenance and reminds although an outage is acknowledged. It shows one of
-- a team's status pages, and its "Delete page" deletes all of them, so delete the extra ones before a rollback if they must not be lost.
-- Down: DROP TABLE "MaintenanceWindow", "MonitorOutage", "MonitorEscalation"; ALTER TABLE "StatusMaintenance" DROP COLUMN "silence"; ALTER TABLE "Server" DROP COLUMN "offlineHeldAt"; with one page per team left: DROP INDEX "StatusPage_teamId_idx"; CREATE UNIQUE INDEX "StatusPage_teamId_key" ON "StatusPage"("teamId").
CREATE TABLE "MaintenanceWindow" (
    "id" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "everything" BOOLEAN NOT NULL DEFAULT false,
    "monitorIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "serverIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "weekdays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "startTime" TEXT,
    "durationMin" INTEGER,
    "timezone" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MaintenanceWindow_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MaintenanceWindow_teamId_idx" ON "MaintenanceWindow"("teamId");
ALTER TABLE "MaintenanceWindow" ADD CONSTRAINT "MaintenanceWindow_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "MonitorEscalation" (
    "monitorId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "afterMin" INTEGER NOT NULL,

    CONSTRAINT "MonitorEscalation_pkey" PRIMARY KEY ("monitorId","channelId")
);
ALTER TABLE "MonitorEscalation" ADD CONSTRAINT "MonitorEscalation_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MonitorEscalation" ADD CONSTRAINT "MonitorEscalation_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "NotificationChannel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "MonitorOutage" (
    "monitorId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "announcedAt" TIMESTAMP(3),
    "ackedAt" TIMESTAMP(3),
    "ackedBy" TEXT,
    "told" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "nextAt" TIMESTAMP(3),

    CONSTRAINT "MonitorOutage_pkey" PRIMARY KEY ("monitorId")
);
CREATE INDEX "MonitorOutage_nextAt_idx" ON "MonitorOutage"("nextAt");
ALTER TABLE "MonitorOutage" ADD CONSTRAINT "MonitorOutage_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The outages that are going on during the update can be acknowledged too. They were announced when they began: at the first DOWN after the
-- last recovery (reminders are written as DOWN as well).
INSERT INTO "MonitorOutage" ("monitorId", "startedAt", "announcedAt")
SELECT m."id", b."ts", b."ts" FROM "Monitor" m
CROSS JOIN LATERAL (SELECT COALESCE((SELECT min(h."ts") FROM "Heartbeat" h WHERE h."monitorId" = m."id" AND h."important" AND h."status" = 'DOWN'
  AND h."ts" > COALESCE((SELECT max(u."ts") FROM "Heartbeat" u WHERE u."monitorId" = m."id" AND u."important" AND u."status" = 'UP'), '-infinity'::timestamp)), CURRENT_TIMESTAMP) AS "ts") b
WHERE m."status" = 'DOWN';

ALTER TABLE "StatusMaintenance" ADD COLUMN "silence" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Server" ADD COLUMN "offlineHeldAt" TIMESTAMP(3);

CREATE INDEX "StatusPage_teamId_idx" ON "StatusPage"("teamId");
DROP INDEX "StatusPage_teamId_key";
