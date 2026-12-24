-- The nightly update window may restart the server when an update needs it (opt-in, off for every server).
ALTER TABLE "Server" ADD COLUMN "patchAutoReboot" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Server" ADD COLUMN "patchAutoRebootBy" TEXT;
-- A reboot the window scheduled is checked against that consent again when it is due.
ALTER TABLE "ServerReboot" ADD COLUMN "byWindow" BOOLEAN NOT NULL DEFAULT false;
