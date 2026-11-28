-- The run spec of a database taken over in place (what the source's container ran with), encrypted like the other credentials.
ALTER TABLE "Database" ADD COLUMN "runSpecEnc" TEXT;
