-- Extra DNS names a database container answers to (a move from Coolify keeps the name Coolify answered to).
ALTER TABLE "Database" ADD COLUMN "networkAliases" TEXT[] NOT NULL DEFAULT '{}';
