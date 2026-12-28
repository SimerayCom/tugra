-- The optional build on the new server after a move ({state, at, reason?}); null = not asked for.
ALTER TABLE "AppMove" ADD COLUMN "warmBuild" JSONB;
