-- CreateTable
CREATE TABLE "AppRunSecrets" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "valuesEnc" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppRunSecrets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AppRunSecrets_appId_key" ON "AppRunSecrets"("appId");

-- AddForeignKey
ALTER TABLE "AppRunSecrets" ADD CONSTRAINT "AppRunSecrets_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;
