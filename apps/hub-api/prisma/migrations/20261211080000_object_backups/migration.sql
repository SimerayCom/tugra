-- Permanent object-storage backups: incremental, client-side encrypted copy of an app-backed MinIO into a separate bucket
-- on an S3 backup destination, run detached on the source server's agent. No credential or object key is stored.
CREATE TABLE "ObjectBackupPolicy" (
  "id" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "createdById" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "serverId" TEXT NOT NULL,
  "appId" TEXT,
  "sourceService" TEXT,
  "sourcePort" INTEGER NOT NULL DEFAULT 9000,
  "buckets" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "destinationId" TEXT NOT NULL,
  "targetBucket" TEXT NOT NULL,
  "targetPrefix" TEXT NOT NULL,
  "cron" TEXT NOT NULL DEFAULT '0 1 * * *',
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "uploadLimitMiBps" INTEGER NOT NULL DEFAULT 20,
  "lastRunAt" TIMESTAMP(3),
  "lastStatus" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ObjectBackupPolicy_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ObjectBackupRun" (
  "id" TEXT NOT NULL,
  "policyId" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'BACKUP',
  "trigger" TEXT NOT NULL DEFAULT 'schedule',
  "status" TEXT NOT NULL DEFAULT 'RUNNING',
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3),
  "stats" JSONB,
  "params" JSONB,
  "error" TEXT,
  "createdById" TEXT,
  CONSTRAINT "ObjectBackupRun_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ObjectBackupPolicy_teamId_createdAt_idx" ON "ObjectBackupPolicy"("teamId", "createdAt");
CREATE INDEX "ObjectBackupPolicy_serverId_idx" ON "ObjectBackupPolicy"("serverId");
CREATE INDEX "ObjectBackupPolicy_appId_idx" ON "ObjectBackupPolicy"("appId");
CREATE INDEX "ObjectBackupRun_policyId_startedAt_idx" ON "ObjectBackupRun"("policyId", "startedAt");
CREATE INDEX "ObjectBackupRun_status_idx" ON "ObjectBackupRun"("status");

ALTER TABLE "ObjectBackupPolicy" ADD CONSTRAINT "ObjectBackupPolicy_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ObjectBackupPolicy" ADD CONSTRAINT "ObjectBackupPolicy_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ObjectBackupRun" ADD CONSTRAINT "ObjectBackupRun_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "ObjectBackupPolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;
