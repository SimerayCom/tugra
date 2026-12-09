-- The expiry date of the certificate a warning was for, so a replaced certificate starts again.
ALTER TABLE "Application" ADD COLUMN "sslWarnedValidTo" TEXT;
