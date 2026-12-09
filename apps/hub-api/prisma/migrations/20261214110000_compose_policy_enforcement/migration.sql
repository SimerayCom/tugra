-- Compose policy enforcement for EXISTING apps. Additive and reversible.
-- Reverse (in this order): remove the table "PolicyException", then the columns "InstanceSettings"."policyGraceEndsAt" and
-- "Application"."policyLegacy". Nothing else references them; removing them only forgets the legacy flag and the grace date.

-- Every app that exists NOW predates the policy (new apps get the default: false = strict from the first deploy).
ALTER TABLE "Application" ADD COLUMN "policyLegacy" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Application" SET "policyLegacy" = true;

-- The warning grace window of those apps ends 30 days after this upgrade. Only recorded on an instance that has apps.
ALTER TABLE "InstanceSettings" ADD COLUMN "policyGraceEndsAt" TIMESTAMP(3);
UPDATE "InstanceSettings" SET "policyGraceEndsAt" = now() + interval '30 days' WHERE EXISTS (SELECT 1 FROM "Application");

CREATE TABLE "PolicyException" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "rules" TEXT[],
    "reason" TEXT NOT NULL,
    "grantedBy" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedBy" TEXT,
    CONSTRAINT "PolicyException_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PolicyException_appId_idx" ON "PolicyException"("appId");
