-- A custom role limited to the projects each member is given. Additive: its permissions are kept apart, so an earlier version finds none.
ALTER TABLE "TeamRole" ADD COLUMN "projectScoped" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "TeamRole" ADD COLUMN "projectPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[];
