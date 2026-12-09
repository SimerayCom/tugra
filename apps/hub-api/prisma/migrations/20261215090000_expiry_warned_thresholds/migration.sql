-- The nearest expiry threshold (days) already warned about, so a missed day still warns once.
ALTER TABLE "ApiToken" ADD COLUMN "expiryWarnedDays" INTEGER;
ALTER TABLE "Application" ADD COLUMN "sslWarnedDays" INTEGER;
