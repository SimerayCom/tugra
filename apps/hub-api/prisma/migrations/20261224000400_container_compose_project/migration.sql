ALTER TABLE "ContainerState" ADD COLUMN "composeProject" TEXT, ADD COLUMN "composeProjectSince" TIMESTAMP(3);
ALTER TABLE "ContainerEvent" ADD COLUMN "composeProject" TEXT;
