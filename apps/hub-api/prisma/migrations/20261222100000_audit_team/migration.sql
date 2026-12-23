-- The team an audit entry belongs to, recorded when it is written (null for older rows and for actions outside any team)
ALTER TABLE "AuditLog" ADD COLUMN "teamId" TEXT;
-- Only rows that carry a team are indexed: every row written before this release has none, so on an existing hub the build reads the
-- audit log once and writes nothing for it (a full index over a large log could outlast the update's health wait and leave this
-- migration marked failed). Team-scoped reads (teamId = …) use it as they would a full index. Prisma cannot declare a
-- partial index, so the schema leaves it out (like deployment_one_running_per_app) and the drift check does not see it.
CREATE INDEX "auditlog_team_created_partial" ON "AuditLog"("teamId", "createdAt") WHERE "teamId" IS NOT NULL;
