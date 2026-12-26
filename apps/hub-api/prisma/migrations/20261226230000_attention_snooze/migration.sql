-- What a person has put off in the dashboard's "Needs attention" list, and until when. Personal: it changes nothing for anyone else.
-- Additive: an older hub never reads the table, and removing a user removes their rows.
-- Down: DROP TABLE "AttentionSnooze";
CREATE TABLE "AttentionSnooze" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttentionSnooze_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AttentionSnooze_userId_key_key" ON "AttentionSnooze"("userId", "key");
ALTER TABLE "AttentionSnooze" ADD CONSTRAINT "AttentionSnooze_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
