-- The Authenticated Origin Pulls setting a rollback (or a restore after a failed deploy) started the running version with; null = the recorded configuration says
ALTER TABLE "Deployment" ADD COLUMN "servedOriginPull" TEXT;
