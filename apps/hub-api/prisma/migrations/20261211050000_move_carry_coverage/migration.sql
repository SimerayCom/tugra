-- A carried scheduled task keeps the source server's time zone and the compose service it runs in.
ALTER TABLE "ScheduledTask" ADD COLUMN "timezone" TEXT;
ALTER TABLE "ScheduledTask" ADD COLUMN "container" TEXT;

-- Settings a move carried and holds off until Tugra is authoritative (tasks, backup schedules).
CREATE TABLE "MigrationHeldSetting" (
    "id" TEXT NOT NULL,
    "opId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "releasedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MigrationHeldSetting_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MigrationHeldSetting_opId_kind_targetId_key" ON "MigrationHeldSetting"("opId", "kind", "targetId");
CREATE INDEX "MigrationHeldSetting_opId_idx" ON "MigrationHeldSetting"("opId");

-- The source platform's deployment history, kept read-only by a move (with the build log the source showed).
CREATE TABLE "ArchivedDeployment" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceRef" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "commitSha" TEXT,
    "commitMessage" TEXT,
    "trigger" TEXT,
    "pullRequest" INTEGER,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "log" TEXT,
    "logCut" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ArchivedDeployment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ArchivedDeployment_appId_source_sourceRef_key" ON "ArchivedDeployment"("appId", "source", "sourceRef");
CREATE INDEX "ArchivedDeployment_appId_startedAt_idx" ON "ArchivedDeployment"("appId", "startedAt");
ALTER TABLE "ArchivedDeployment" ADD CONSTRAINT "ArchivedDeployment_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;
