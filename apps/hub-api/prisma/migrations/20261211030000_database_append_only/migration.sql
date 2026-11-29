-- Redis / KeyDB: run the copy with the append-only file on, as the source did.
ALTER TABLE "Database" ADD COLUMN "appendOnly" BOOLEAN NOT NULL DEFAULT false;
