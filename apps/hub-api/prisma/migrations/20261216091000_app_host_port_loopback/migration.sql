-- Publish an app's host port on 127.0.0.1 only. Additive with a false default: every existing row keeps publishing on every interface,
-- exactly as before. Down: ALTER TABLE "Application" DROP COLUMN "hostPortLoopback";
ALTER TABLE "Application" ADD COLUMN "hostPortLoopback" BOOLEAN NOT NULL DEFAULT false;
