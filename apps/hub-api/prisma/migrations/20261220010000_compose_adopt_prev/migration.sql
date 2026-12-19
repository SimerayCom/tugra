-- The adopted registration a stack conversion replaced, kept for its undo (empty for every existing app)
ALTER TABLE "Application" ADD COLUMN "composeAdoptPrev" JSONB;
