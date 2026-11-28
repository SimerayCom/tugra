-- Campaign orchestration: a scoped run's own plan binding, the campaign's last start refusal and notified hold, the takeover's live sub-step
ALTER TABLE "MigrationRun" ADD COLUMN "scopeBinding" JSONB;
ALTER TABLE "MigrationCampaign" ADD COLUMN "startRefusal" JSONB;
ALTER TABLE "MigrationCampaign" ADD COLUMN "heldNotice" TEXT;
ALTER TABLE "CoolifyTakeover" ADD COLUMN "phase" TEXT;
