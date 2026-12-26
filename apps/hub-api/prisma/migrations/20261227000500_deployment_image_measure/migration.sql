-- What an image's size means depends on the server's Docker: keep the packed size apart from the unpacked one, and which Docker measured them.
-- Additive and nullable: older rows stay null and an older hub never reads the columns.
-- Down: ALTER TABLE "Deployment" DROP COLUMN "imageContentBytes", DROP COLUMN "imageEngine";
ALTER TABLE "Deployment" ADD COLUMN "imageContentBytes" DOUBLE PRECISION, ADD COLUMN "imageEngine" TEXT;
