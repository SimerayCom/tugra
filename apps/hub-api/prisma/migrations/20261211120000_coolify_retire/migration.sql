-- CreateTable
CREATE TABLE "CoolifyRetire" (
    "id" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "coolifyHostId" TEXT NOT NULL,
    "coolifyServerUuid" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'BACKING_UP',
    "destinationId" TEXT NOT NULL,
    "backupStamp" TEXT,
    "backup" JSONB NOT NULL DEFAULT '[]',
    "before" JSONB,
    "failureCode" TEXT,
    "retiredAt" TIMESTAMP(3),
    "undoneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CoolifyRetire_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CoolifyRetire_serverId_createdAt_idx" ON "CoolifyRetire"("serverId", "createdAt" DESC);
