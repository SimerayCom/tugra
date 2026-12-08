-- AlterTable
ALTER TABLE "Application" ADD COLUMN "templateComposeHashes" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Backfill: every COMPOSE app that already carries a template slug keeps the template exceptions it had, for the compose
-- text it has TODAY. Such a row is either a hub template install, or a compose a user pasted/edited that already passed the
-- full create/edit-time policy (which refuses docker.sock, privileged and the rest), so the backfill grants nothing new.
UPDATE "Application"
   SET "templateComposeHashes" = ARRAY[encode(sha256(convert_to("composeFile", 'UTF8')), 'hex')]
 WHERE "templateSlug" IS NOT NULL AND "source" = 'COMPOSE' AND "composeFile" IS NOT NULL;
