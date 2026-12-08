-- AlterTable
-- sha256 of every compose text the HUB derived from the catalog template for this app. Rows that predate it are NOT blessed
-- here (a `templateSlug` is client-settable on create, so it proves nothing); the hub verifies them at start-up against the
-- catalog output and records the hash only for byte-identical matches (TemplateProvenanceBackfillService).
ALTER TABLE "Application" ADD COLUMN "templateComposeHashes" TEXT[] DEFAULT ARRAY[]::TEXT[];
