-- When the image build of a deploy is over, so it stops holding its host's build slot while it cuts over, soaks and checks health.
-- Additive and nullable: a running deploy from before the update keeps its slot until it ends, as before.
-- Down: ALTER TABLE "Deployment" DROP COLUMN "buildFinishedAt";
ALTER TABLE "Deployment" ADD COLUMN "buildFinishedAt" TIMESTAMP(3);
