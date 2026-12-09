-- Per-domain DNS, certificate and temporary-address evidence of an app move (no secrets).
ALTER TABLE "AppMove" ADD COLUMN "domainsReport" JSONB;
