-- The panel shows every time in the signed-in user's zone, else the hub-wide default chosen at install (IANA names).
ALTER TABLE "User" ADD COLUMN "timezone" TEXT;
ALTER TABLE "InstanceSettings" ADD COLUMN "defaultTimezone" TEXT;
