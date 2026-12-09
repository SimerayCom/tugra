-- The admin policy exceptions a deployment relied on (empty = none). A start / restart of a stack whose running deployment used an
-- exception that has since expired or been revoked is refused. Additive and reversible.
-- Reverse: ALTER TABLE "Deployment" DROP COLUMN "policyExceptionIds";
ALTER TABLE "Deployment" ADD COLUMN "policyExceptionIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
