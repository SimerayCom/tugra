-- Test runs (off by default): the switch, the servers a team opened for them, what may run, the runs, and the room each attempt holds.
-- Down: DROP TABLE "TestLease", "TestRun", "TestProfile", "TestWorker", "TestEngineSettings";

-- CreateTable
CREATE TABLE "TestEngineSettings" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TestEngineSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TestWorker" (
    "serverId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "cpuMilli" INTEGER NOT NULL,
    "memMb" INTEGER NOT NULL,
    "maxRuns" INTEGER NOT NULL DEFAULT 1,
    "quarantinedAt" TIMESTAMP(3),
    "quarantineReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TestWorker_pkey" PRIMARY KEY ("serverId")
);

-- CreateTable
CREATE TABLE "TestProfile" (
    "id" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "projectId" TEXT,
    "name" TEXT NOT NULL,
    "image" TEXT NOT NULL,
    "command" TEXT[],
    "cpuMilli" INTEGER NOT NULL,
    "memMb" INTEGER NOT NULL,
    "scratchMb" INTEGER NOT NULL,
    "pids" INTEGER NOT NULL,
    "timeoutSec" INTEGER NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TestProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TestRun" (
    "id" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "profileId" TEXT,
    "projectId" TEXT,
    "profileName" TEXT NOT NULL,
    "image" TEXT NOT NULL,
    "commitSha" TEXT NOT NULL,
    "command" TEXT[],
    "cpuMilli" INTEGER NOT NULL,
    "memMb" INTEGER NOT NULL,
    "scratchMb" INTEGER NOT NULL,
    "pids" INTEGER NOT NULL,
    "timeoutSec" INTEGER NOT NULL,
    "priority" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "inputDigest" TEXT NOT NULL,
    "requestedBy" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'QUEUED',
    "result" TEXT,
    "reason" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "revisionMatch" BOOLEAN,
    "exitCode" INTEGER,
    "output" TEXT,
    "cpuMs" BIGINT,
    "memPeakBytes" BIGINT,
    "cancelRequestedAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "TestRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TestLease" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "serverId" TEXT NOT NULL,
    "cpuMilli" INTEGER NOT NULL,
    "memMb" INTEGER NOT NULL,
    "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cleanTries" INTEGER NOT NULL DEFAULT 0,
    "releasedAt" TIMESTAMP(3),
    "receipt" JSONB,

    CONSTRAINT "TestLease_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TestWorker_teamId_idx" ON "TestWorker"("teamId");

-- CreateIndex
CREATE UNIQUE INDEX "TestProfile_teamId_name_key" ON "TestProfile"("teamId", "name");

-- CreateIndex
CREATE INDEX "TestRun_teamId_createdAt_idx" ON "TestRun"("teamId", "createdAt");

-- CreateIndex
CREATE INDEX "TestRun_state_priority_createdAt_idx" ON "TestRun"("state", "priority", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "TestRun_teamId_idempotencyKey_key" ON "TestRun"("teamId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "TestLease_serverId_releasedAt_idx" ON "TestLease"("serverId", "releasedAt");

-- CreateIndex
CREATE UNIQUE INDEX "TestLease_runId_attempt_key" ON "TestLease"("runId", "attempt");

-- AddForeignKey
ALTER TABLE "TestWorker" ADD CONSTRAINT "TestWorker_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestWorker" ADD CONSTRAINT "TestWorker_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestProfile" ADD CONSTRAINT "TestProfile_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestRun" ADD CONSTRAINT "TestRun_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestRun" ADD CONSTRAINT "TestRun_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "TestProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestLease" ADD CONSTRAINT "TestLease_runId_fkey" FOREIGN KEY ("runId") REFERENCES "TestRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestLease" ADD CONSTRAINT "TestLease_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "TestWorker"("serverId") ON DELETE CASCADE ON UPDATE CASCADE;
