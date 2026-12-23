-- The team an audit entry belongs to, recorded when it is written (null for older rows and for actions outside any team)
ALTER TABLE "AuditLog" ADD COLUMN "teamId" TEXT;
CREATE INDEX "AuditLog_teamId_createdAt_idx" ON "AuditLog"("teamId", "createdAt");
