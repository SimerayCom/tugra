-- How long each stage of a deployment took (clone, build, push, health check, switch, watch), kept apart from its log.
-- Additive and nullable: older rows stay null and an older hub never reads it.
-- Down: ALTER TABLE "Deployment" DROP COLUMN "stageTimings";
ALTER TABLE "Deployment" ADD COLUMN "stageTimings" JSONB;
