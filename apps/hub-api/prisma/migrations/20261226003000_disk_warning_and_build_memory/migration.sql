-- The most memory the image builds of a server may use together; null = automatic (what is free when a build starts).
ALTER TABLE "Server" ADD COLUMN "buildMemoryLimitMb" INTEGER;
-- A first, lower limit of a percent monitor that only warns: the monitor stays UP until thresholdPct. "warnedAt" = that warning was sent.
ALTER TABLE "Monitor" ADD COLUMN "warnPct" INTEGER;
ALTER TABLE "Monitor" ADD COLUMN "warnedAt" TIMESTAMP(3);
-- The disk monitors Tugra made itself warn at 80 %, like the ones it makes from now on.
UPDATE "Monitor" SET "warnPct" = 80 WHERE "auto" AND "type" = 'METRIC' AND "metric" = 'DISK' AND "thresholdPct" > 80;
