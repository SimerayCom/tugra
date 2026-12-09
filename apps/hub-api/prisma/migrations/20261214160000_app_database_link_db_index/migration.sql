-- The Redis logical database an app's link connects to (redis://host:port/<n>), so a relink keeps it. Additive and reversible.
-- Reverse: ALTER TABLE "AppDatabaseLink" DROP COLUMN "dbIndex";
ALTER TABLE "AppDatabaseLink" ADD COLUMN "dbIndex" INTEGER;
