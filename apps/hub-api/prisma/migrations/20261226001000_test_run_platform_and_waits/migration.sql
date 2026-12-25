-- Test runs: the system a worker offers and a profile asks for, and how long a run waited for what.
-- Down: ALTER TABLE "TestWorker" DROP COLUMN "os"; ALTER TABLE "TestProfile" DROP COLUMN "os", DROP COLUMN "arch"; ALTER TABLE "TestRun" DROP COLUMN "os", DROP COLUMN "arch", DROP COLUMN "reasonAt", DROP COLUMN "waitedMs";

-- AlterTable
ALTER TABLE "TestProfile" ADD COLUMN     "arch" TEXT,
ADD COLUMN     "os" TEXT NOT NULL DEFAULT 'linux';

-- AlterTable
ALTER TABLE "TestRun" ADD COLUMN     "arch" TEXT,
ADD COLUMN     "os" TEXT NOT NULL DEFAULT 'linux',
ADD COLUMN     "reasonAt" TIMESTAMP(3),
ADD COLUMN     "waitedMs" JSONB NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "TestWorker" ADD COLUMN     "os" TEXT NOT NULL DEFAULT 'linux';
