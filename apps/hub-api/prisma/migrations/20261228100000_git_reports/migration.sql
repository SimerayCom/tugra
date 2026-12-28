-- Commit statuses and a comment on the pull request, written to the repository's host after a deploy (per app, off by default).
-- Additive. An older hub ignores the columns and tables: it writes nothing to the host, and a status that was pending stays pending there.
-- Down: DROP TABLE "DeploymentReport", "PreviewComment"; ALTER TABLE "Application" DROP COLUMN "gitReportSince", DROP COLUMN "gitReportProvider";
ALTER TABLE "Application" ADD COLUMN "gitReportSince" TIMESTAMP(3), ADD COLUMN "gitReportProvider" TEXT;

CREATE TABLE "DeploymentReport" (
    "id" TEXT NOT NULL,
    "deploymentId" TEXT,
    "appId" TEXT NOT NULL,
    "sha" TEXT,
    "context" TEXT,
    "state" TEXT,
    "problem" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAt" TIMESTAMP(3),
    "settledAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeploymentReport_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DeploymentReport_deploymentId_key" ON "DeploymentReport"("deploymentId");
CREATE INDEX "DeploymentReport_state_settledAt_idx" ON "DeploymentReport"("state", "settledAt");
CREATE INDEX "DeploymentReport_appId_updatedAt_idx" ON "DeploymentReport"("appId", "updatedAt");
ALTER TABLE "DeploymentReport" ADD CONSTRAINT "DeploymentReport_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "PreviewComment" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "prNumber" INTEGER NOT NULL,
    "commentId" TEXT,
    "bodyHash" TEXT,
    "closed" BOOLEAN NOT NULL DEFAULT false,
    "problem" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PreviewComment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PreviewComment_appId_prNumber_key" ON "PreviewComment"("appId", "prNumber");
ALTER TABLE "PreviewComment" ADD CONSTRAINT "PreviewComment_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;
