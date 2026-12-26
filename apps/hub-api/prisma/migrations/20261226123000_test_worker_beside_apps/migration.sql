-- Test runs: a worker is a server for tests only unless a person says that they may run beside apps.
-- Down: ALTER TABLE "TestWorker" DROP COLUMN "besideApps";

-- AlterTable
ALTER TABLE "TestWorker" ADD COLUMN     "besideApps" BOOLEAN NOT NULL DEFAULT false;
