-- The certificate follow-up's indexed work queue and the durable Let's Encrypt budget (no secrets).
ALTER TABLE "AppMove" ADD COLUMN "certNextAt" TIMESTAMP(3);
CREATE INDEX "AppMove_certNextAt_idx" ON "AppMove"("certNextAt");

CREATE TABLE "AcmeReservation" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "registeredDomain" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "outcome" TEXT NOT NULL DEFAULT 'reserved',
    "retryAfter" TIMESTAMP(3),
    "moveId" TEXT,
    "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "AcmeReservation_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AcmeReservation_hostname_reservedAt_idx" ON "AcmeReservation"("hostname", "reservedAt");
CREATE INDEX "AcmeReservation_registeredDomain_reservedAt_idx" ON "AcmeReservation"("registeredDomain", "reservedAt");
CREATE INDEX "AcmeReservation_serverId_reservedAt_idx" ON "AcmeReservation"("serverId", "reservedAt");
