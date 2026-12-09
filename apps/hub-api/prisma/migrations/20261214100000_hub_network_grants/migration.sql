-- Network grants: additive. Reverse by removing the table "HubNetwork" (nothing else references it).
CREATE TABLE "HubNetwork" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "projectId" TEXT,
    "legacy" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "HubNetwork_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "HubNetwork_serverId_name_key" ON "HubNetwork"("serverId", "name");
CREATE INDEX "HubNetwork_teamId_idx" ON "HubNetwork"("teamId");
