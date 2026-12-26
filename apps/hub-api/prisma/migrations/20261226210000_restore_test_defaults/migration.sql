-- Restore tests by default. A team made from now on has them on; every team that exists today keeps them off and gets one notice that offers to turn
-- them on. A database can say "on" or "off" for itself; null follows its team.
-- Additive: an older hub ignores these columns, and a team it creates takes the column defaults.
-- "temporary" marks the database a restore test starts and removes, so that it is not itself counted or tested.
-- Down: ALTER TABLE "Database" DROP COLUMN "restoreTestMode", DROP COLUMN "temporary"; ALTER TABLE "Team" DROP COLUMN "restoreTestEnabled", DROP COLUMN "restoreTestCron", DROP COLUMN "restoreTestNotice";
ALTER TABLE "Database" ADD COLUMN "restoreTestMode" TEXT,
                       ADD COLUMN "temporary" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Team" ADD COLUMN "restoreTestEnabled" BOOLEAN NOT NULL DEFAULT false,
                   ADD COLUMN "restoreTestCron" TEXT,
                   ADD COLUMN "restoreTestNotice" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Team" ALTER COLUMN "restoreTestEnabled" SET DEFAULT true,
                   ALTER COLUMN "restoreTestNotice" SET DEFAULT false;
