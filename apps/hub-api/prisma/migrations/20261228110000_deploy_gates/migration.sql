-- What a deployment has to pass before it starts (per app, off by default): a passed test, an approval, no freeze.
-- Additive. An older hub ignores all of it: deployments that waited at the gate start there as soon as it asks the queue, on the newest commit.
-- Down: DROP TABLE "DeploymentGate"; ALTER TABLE "Deployment" DROP COLUMN "commitPinned", DROP COLUMN "pastGate"; ALTER TABLE "Application" DROP COLUMN "deployGate";
ALTER TABLE "Application" ADD COLUMN "deployGate" JSONB;
ALTER TABLE "Deployment" ADD COLUMN "commitPinned" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "pastGate" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "DeploymentGate" (
    "deploymentId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "commitSha" TEXT,
    "commitState" TEXT NOT NULL,
    "lookups" INTEGER NOT NULL DEFAULT 0,
    "lookAt" TIMESTAMP(3),
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "forcedBy" TEXT,
    "forcedAt" TIMESTAMP(3),
    "stopped" TEXT,
    "toldAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeploymentGate_pkey" PRIMARY KEY ("deploymentId")
);
CREATE INDEX "DeploymentGate_toldAt_idx" ON "DeploymentGate"("toldAt");
ALTER TABLE "DeploymentGate" ADD CONSTRAINT "DeploymentGate_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
