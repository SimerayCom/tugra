-- Which hub copy runs the app when several copies share this database (HUB_HA=1). One row, renewed by its holder; the times are the
-- database's own, so the clocks of the copies do not matter. Additive: a hub without HUB_HA never reads or writes the table.
-- Down: DROP TABLE "HubLeader";
CREATE TABLE "HubLeader" (
    "id" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "epoch" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "claimedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "HubLeader_pkey" PRIMARY KEY ("id")
);
