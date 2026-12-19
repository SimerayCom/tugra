-- How a volume backup treats the app while it copies ("none" for every existing app: the live copy it always took)
ALTER TABLE "Application" ADD COLUMN "volumeBackupQuiesce" TEXT NOT NULL DEFAULT 'none';
