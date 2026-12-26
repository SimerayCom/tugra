-- OpenTelemetry data an app sends to the hub: the app's switch, and one row per file kept in its S3 destination.
-- Additive: two new tables, off for every app until someone turns it on; an older hub never looks at them.
-- Down: DROP TABLE "ObserveChunk"; DROP TABLE "AppObserve"; (the files stay in the bucket under tugra-observe/)
CREATE TABLE "AppObserve" (
  "id" TEXT NOT NULL,
  "appId" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "destinationId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "tokenEnc" TEXT NOT NULL,
  "retentionDays" INTEGER NOT NULL DEFAULT 7,
  "maxMb" INTEGER NOT NULL DEFAULT 500,
  "lastAt" TIMESTAMP(3),
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AppObserve_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AppObserve_appId_key" ON "AppObserve"("appId");
CREATE UNIQUE INDEX "AppObserve_tokenHash_key" ON "AppObserve"("tokenHash");
ALTER TABLE "AppObserve" ADD CONSTRAINT "AppObserve_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ObserveChunk" (
  "id" TEXT NOT NULL,
  "appId" TEXT NOT NULL,
  "signal" TEXT NOT NULL,
  "destinationId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "fromAt" TIMESTAMP(3) NOT NULL,
  "toAt" TIMESTAMP(3) NOT NULL,
  "items" INTEGER NOT NULL,
  "bytes" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ObserveChunk_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ObserveChunk_appId_signal_toAt_idx" ON "ObserveChunk"("appId", "signal", "toAt");
