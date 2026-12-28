-- Write-only variables, when a value was last changed and read, and audit entries that count instead of repeating.
-- Additive: an older hub never looks at the columns (it would return a write-only value again, so a rollback of the hub undoes the hiding).
-- Down: DROP TABLE "AppVariableHistory"; DROP INDEX "auditlog_bucket_partial"; ALTER TABLE "AuditLog" DROP COLUMN "bucket", DROP COLUMN "count", DROP COLUMN "lastAt"; ALTER TABLE "Application" DROP COLUMN "writeOnlyEnv"; and the three columns of each variable table.
ALTER TABLE "Application" ADD COLUMN "writeOnlyEnv" TEXT[] DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "SharedVariable" ADD COLUMN "writeOnly" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "valueChangedAt" TIMESTAMP(3), ADD COLUMN "lastReadAt" TIMESTAMP(3);
ALTER TABLE "ProjectVariable" ADD COLUMN "writeOnly" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "valueChangedAt" TIMESTAMP(3), ADD COLUMN "lastReadAt" TIMESTAMP(3);
ALTER TABLE "EnvironmentVariable" ADD COLUMN "writeOnly" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "valueChangedAt" TIMESTAMP(3), ADD COLUMN "lastReadAt" TIMESTAMP(3);

CREATE TABLE "AppVariableHistory" (
    "appId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "valueChangedAt" TIMESTAMP(3),
    "lastReadAt" TIMESTAMP(3),

    CONSTRAINT "AppVariableHistory_pkey" PRIMARY KEY ("appId","key")
);
ALTER TABLE "AppVariableHistory" ADD CONSTRAINT "AppVariableHistory_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AuditLog" ADD COLUMN "bucket" TEXT, ADD COLUMN "count" INTEGER NOT NULL DEFAULT 1, ADD COLUMN "lastAt" TIMESTAMP(3);
-- Only counted rows are indexed: every row written before this release has no bucket, so the build reads the log once and writes nothing for it.
CREATE UNIQUE INDEX "auditlog_bucket_partial" ON "AuditLog"("bucket") WHERE "bucket" IS NOT NULL;
