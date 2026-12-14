-- The Cloudflare ranges tag a locked app's serving container was rendered with (null = not locked). Additive and nullable: every existing
-- row reads null, which is what it is. Down: ALTER TABLE "Application" DROP COLUMN "originLockRanges";
ALTER TABLE "Application" ADD COLUMN "originLockRanges" TEXT;
