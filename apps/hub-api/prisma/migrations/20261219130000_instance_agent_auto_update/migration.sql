-- The agents' own switch for the automatic rollout. Additive and nullable: NULL follows autoUpdate, exactly as before.
-- Down: ALTER TABLE "InstanceSettings" DROP COLUMN "agentAutoUpdate";
ALTER TABLE "InstanceSettings" ADD COLUMN "agentAutoUpdate" BOOLEAN;
