-- App moves a project move already started (forward moves, and the moves back of an owner's undo) belong to it: the project move owns the
-- retention of their archives. Rows written before the parent was recorded at creation get it here.
UPDATE "AppMove" AS a
SET "parentId" = pm."id"
FROM "ProjectMove" AS pm, jsonb_each(COALESCE(pm."plan" -> 'apps', '{}'::jsonb)) AS e(key, value)
WHERE a."parentId" IS NULL AND e.value ->> 'moveId' = a."id";

UPDATE "AppMove" AS a
SET "parentId" = pm."id"
FROM "ProjectMove" AS pm, jsonb_each(COALESCE(pm."plan" -> 'undo' -> 'apps', '{}'::jsonb)) AS e(key, value)
WHERE a."parentId" IS NULL AND e.value ->> 'moveId' = a."id";

-- A project move whose "safety copy expires soon" notice already went out (the first version kept that in the plan) must not announce it again.
UPDATE "ProjectMove"
SET "reminderAt" = ("plan" ->> 'safetyRemindedAt')::timestamp
WHERE "reminderAt" IS NULL AND ("plan" ->> 'safetyRemindedAt') IS NOT NULL;
