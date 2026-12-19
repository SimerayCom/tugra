-- The time of the newest server sample a metric monitor has judged, so one sample counts once toward a recovery. Additive and
-- nullable: existing rows start with no sample seen and count their next one as before. Down: ALTER TABLE "Monitor" DROP COLUMN "lastSampleAt";
ALTER TABLE "Monitor" ADD COLUMN "lastSampleAt" TIMESTAMP(3);
