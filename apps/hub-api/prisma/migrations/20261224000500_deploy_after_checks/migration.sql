-- AlterTable
ALTER TABLE "Application" ADD COLUMN     "deployAfterChecks" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "checkedCommit" TEXT;

-- CreateTable
CREATE TABLE "AppChecksWait" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "sha" TEXT NOT NULL,
    "message" TEXT,
    "state" TEXT NOT NULL DEFAULT 'waiting',
    "detail" TEXT,
    "since" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checkedAt" TIMESTAMP(3),

    CONSTRAINT "AppChecksWait_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AppChecksWait_since_idx" ON "AppChecksWait"("since");

-- CreateIndex
CREATE UNIQUE INDEX "AppChecksWait_appId_sha_key" ON "AppChecksWait"("appId", "sha");

-- AddForeignKey
ALTER TABLE "AppChecksWait" ADD CONSTRAINT "AppChecksWait_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;
