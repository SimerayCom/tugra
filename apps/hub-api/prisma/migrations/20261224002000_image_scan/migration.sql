-- Image vulnerability scan (off by default): settings, the kept public advisories, and each container's packages and open advisories.
-- Down: DROP TABLE "ImageScan", "VulnAdvisory", "VulnFeed", "ImageScanSettings";

-- CreateTable
CREATE TABLE "ImageScanSettings" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImageScanSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VulnFeed" (
    "id" TEXT NOT NULL,
    "etag" TEXT,
    "ecosystems" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "records" INTEGER NOT NULL DEFAULT 0,
    "fetchedAt" TIMESTAMP(3),
    "attemptAt" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "VulnFeed_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VulnAdvisory" (
    "ecosystem" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "advisories" JSONB NOT NULL,

    CONSTRAINT "VulnAdvisory_pkey" PRIMARY KEY ("ecosystem","name")
);

-- CreateTable
CREATE TABLE "ImageScan" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "container" TEXT NOT NULL,
    "containerId" TEXT NOT NULL,
    "imageId" TEXT,
    "distro" TEXT NOT NULL DEFAULT '',
    "release" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL,
    "packages" JSONB NOT NULL DEFAULT '[]',
    "packageCount" INTEGER NOT NULL DEFAULT 0,
    "critical" INTEGER NOT NULL DEFAULT 0,
    "high" INTEGER NOT NULL DEFAULT 0,
    "medium" INTEGER NOT NULL DEFAULT 0,
    "low" INTEGER NOT NULL DEFAULT 0,
    "unknown" INTEGER NOT NULL DEFAULT 0,
    "fixable" INTEGER NOT NULL DEFAULT 0,
    "findings" JSONB NOT NULL DEFAULT '[]',
    "readAt" TIMESTAMP(3) NOT NULL,
    "matchedAt" TIMESTAMP(3),

    CONSTRAINT "ImageScan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ImageScan_serverId_idx" ON "ImageScan"("serverId");

-- CreateIndex
CREATE UNIQUE INDEX "ImageScan_applicationId_container_key" ON "ImageScan"("applicationId", "container");

-- AddForeignKey
ALTER TABLE "ImageScan" ADD CONSTRAINT "ImageScan_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;
