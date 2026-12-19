-- The owner's own origin-pull certificate for Authenticated Origin Pulls (none for every existing app)
ALTER TABLE "Application" ADD COLUMN "cloudflareAopCa" TEXT;
