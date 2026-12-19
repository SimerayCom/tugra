-- Authenticated Origin Pulls on top of the Cloudflare lock (off for every existing app)
ALTER TABLE "Application" ADD COLUMN "cloudflareAop" BOOLEAN NOT NULL DEFAULT false;
