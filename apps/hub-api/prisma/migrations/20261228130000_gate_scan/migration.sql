-- What was found in the image of a deployment that the look into its image stopped.
-- Additive. An older hub ignores the column.
-- Down: ALTER TABLE "DeploymentGate" DROP COLUMN "scan";
ALTER TABLE "DeploymentGate" ADD COLUMN "scan" JSONB;
