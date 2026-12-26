-- Repositories an app of a project got an image from with its own registry login. Starts empty: an app from before this release is listed by
-- its settings, as until now, and gets its rows with its next deploy.
CREATE TABLE "PrivateImage" (
    "id" TEXT NOT NULL,
    "projectId" TEXT,
    "repo" TEXT NOT NULL,
    "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrivateImage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PrivateImage_projectId_repo_key" ON "PrivateImage"("projectId", "repo");
ALTER TABLE "PrivateImage" ADD CONSTRAINT "PrivateImage_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;
