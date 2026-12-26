-- A personal access token limited to one project. Additive: an earlier version ignores both columns.
ALTER TABLE "ApiToken" ADD COLUMN "projectId" TEXT;
ALTER TABLE "ApiToken" ADD COLUMN "projectScopes" TEXT[] DEFAULT ARRAY[]::TEXT[];
