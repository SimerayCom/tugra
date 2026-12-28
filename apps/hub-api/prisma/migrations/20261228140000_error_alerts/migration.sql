-- Alerts about errors of apps: a new one, one that came back, one that happens much more often. One row for each error somebody is told about.
-- Additive. An older hub ignores the tables and the column: it tells nobody, and what it resolves is told by the next newer one.
-- Down: DROP TABLE "ErrorAlert", "ErrorEscalation"; ALTER TABLE "ObserveSource" DROP COLUMN "alertOn"; ALTER TABLE "ErrorGroup" DROP COLUMN "named";
CREATE TABLE "ErrorAlert" (
    "groupId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "announcedAt" TIMESTAMP(3),
    "ackedAt" TIMESTAMP(3),
    "ackedBy" TEXT,
    "told" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "heard" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "closing" TEXT,
    "risenAt" TIMESTAMP(3),
    "nextAt" TIMESTAMP(3),

    CONSTRAINT "ErrorAlert_pkey" PRIMARY KEY ("groupId")
);
CREATE INDEX "ErrorAlert_nextAt_idx" ON "ErrorAlert"("nextAt");
ALTER TABLE "ErrorAlert" ADD CONSTRAINT "ErrorAlert_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "ErrorGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ErrorEscalation" (
    "sourceId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "afterMin" INTEGER NOT NULL,

    CONSTRAINT "ErrorEscalation_pkey" PRIMARY KEY ("sourceId","channelId")
);
ALTER TABLE "ErrorEscalation" ADD CONSTRAINT "ErrorEscalation_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "ObserveSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ErrorEscalation" ADD CONSTRAINT "ErrorEscalation_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "NotificationChannel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- False for what is there: its next event says whether it has a name.
ALTER TABLE "ErrorGroup" ADD COLUMN "named" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ObserveSource" ADD COLUMN "alertOn" TEXT[] DEFAULT ARRAY['new', 'returned', 'rising']::TEXT[];
