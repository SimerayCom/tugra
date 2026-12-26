-- One row per update the hub started: what it was asked for, how it went and what it left behind. It outlives the restart in the middle of the
-- update, so the result can be read later. Additive: an older hub never reads the table.
-- Down: DROP TABLE "UpdateRun";
CREATE TABLE "UpdateRun" (
    "id" TEXT NOT NULL,
    "fromVersion" TEXT NOT NULL,
    "toVersion" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "auto" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'running',
    "code" TEXT,
    "error" TEXT,
    "needBytes" BIGINT,
    "haveBytes" BIGINT,
    "steps" JSONB,
    "snapshotPath" TEXT,
    "filesPath" TEXT,
    "checkout" TEXT,
    "recovery" JSONB,
    "checkedBefore" BOOLEAN NOT NULL DEFAULT false,
    "apps" JSONB,
    "interrupted" JSONB,
    "notes" TEXT,
    "changelogUrl" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "UpdateRun_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "UpdateRun_startedAt_idx" ON "UpdateRun"("startedAt");
CREATE INDEX "UpdateRun_status_idx" ON "UpdateRun"("status");
