-- Whether a new version that gives the HTTP health check no answer may still go live. Before this release it always did, so every app that
-- exists now keeps that (true), with a warning; the first version that does answer turns it off. New apps start with false: such a deploy fails.
ALTER TABLE "Application" ADD COLUMN "healthSilentAllowed" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Application" ALTER COLUMN "healthSilentAllowed" SET DEFAULT false;
-- Only an app that has such a check today keeps it: one that gets its first (a domain, a changed setting) gets a new check, which is strict.
UPDATE "Application" SET "healthSilentAllowed" = false
WHERE COALESCE("healthCheckType", CASE WHEN COALESCE("healthCmd", '') <> '' THEN 'CMD' WHEN COALESCE("domain", '') <> '' THEN 'HTTP' ELSE 'NONE' END) <> 'HTTP'
   OR (COALESCE("domain", '') = '' AND "hostPort" IS NULL);
-- When a version last went live that way; null once a version has answered.
ALTER TABLE "Application" ADD COLUMN "healthSilentAt" TIMESTAMP(3);
