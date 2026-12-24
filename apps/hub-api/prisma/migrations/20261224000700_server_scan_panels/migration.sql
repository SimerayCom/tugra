-- AlterTable
ALTER TABLE "Server" ADD COLUMN "scanPanels" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Servers that were already scanned show their panels at once, not after their next scan.
UPDATE "Server" SET "scanPanels" = ARRAY(
  SELECT s->>'id' FROM jsonb_array_elements("scanReport"->'software') s
  WHERE s->>'id' IS NOT NULL AND (s->>'kind' = 'panel' OR (s->>'kind' = 'platform' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements("scanReport"->'containers') c WHERE c->>'platformInfra' = 'true' AND c->>'managedBy' = s->>'id'
  ))) ORDER BY 1
)
WHERE jsonb_typeof("scanReport"->'software') = 'array' AND jsonb_typeof("scanReport"->'containers') = 'array';
