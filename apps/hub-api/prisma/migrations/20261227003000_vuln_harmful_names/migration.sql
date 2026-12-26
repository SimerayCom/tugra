CREATE TABLE "VulnHarmfulNames" (
    "feed" TEXT NOT NULL,
    "names" BYTEA NOT NULL,

    CONSTRAINT "VulnHarmfulNames_pkey" PRIMARY KEY ("feed")
);
