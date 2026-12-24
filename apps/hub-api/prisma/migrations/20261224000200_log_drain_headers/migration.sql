-- Custom request headers of an HTTP log drain (encrypted JSON object); NULL for every existing row.
ALTER TABLE "LogDrain" ADD COLUMN "headersEnc" TEXT;
