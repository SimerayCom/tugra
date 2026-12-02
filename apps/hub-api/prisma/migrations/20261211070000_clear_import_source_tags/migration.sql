-- The importer used to tag every app it created with "imported" + the source ("coolify" / "dokploy"; "coolify-service" for compose services).
-- They are informational only, and a finished guided migration now removes them at FINALIZE. This does the same for the runs that already
-- completed: exactly those tags come off the applications the run's import op(s) created (BulkTask rows of the run's opId and opHistory);
-- every other tag stays. Idempotent: array_remove on a tag that is not there changes nothing.
UPDATE "Application" a
SET "tags" = array_remove(array_remove(array_remove(array_remove(a."tags", 'imported'), 'coolify'), 'dokploy'), 'coolify-service')
WHERE a."tags" && ARRAY['imported', 'coolify', 'dokploy', 'coolify-service']::text[]
  AND a."id" IN (
    SELECT t."resourceId"
    FROM "BulkTask" t
    JOIN "MigrationRun" r ON t."opId" = r."opId" OR t."opId" = ANY (r."opHistory")
    WHERE r."status" = 'COMPLETED'
      AND t."status" = 'DONE'
      AND t."resourceType" = 'application'
      AND t."resourceId" IS NOT NULL
  );
