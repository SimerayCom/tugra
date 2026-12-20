-- The owner's nightly OS update window (off for every existing server)
ALTER TABLE "Server" ADD COLUMN "patchAutoApply" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Server" ADD COLUMN "patchAutoHour" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "Server" ADD COLUMN "patchAutoAppliedAt" TIMESTAMP(3);
