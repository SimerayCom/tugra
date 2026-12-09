-- The carried images a compose deployment actually ran with, so a rollback to it can run them again. Additive and reversible.
-- Reverse: ALTER TABLE "Deployment" DROP COLUMN "composeCarryApplied";
ALTER TABLE "Deployment" ADD COLUMN "composeCarryApplied" JSONB;
