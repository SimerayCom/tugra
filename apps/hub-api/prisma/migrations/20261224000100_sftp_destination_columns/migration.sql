-- Where an SFTP destination is and how to log in (the password / private key are stored encrypted). NULL for every other type.
ALTER TABLE "BackupDestination"
  ADD COLUMN "sftpHost" TEXT,
  ADD COLUMN "sftpPort" INTEGER,
  ADD COLUMN "sftpUsername" TEXT,
  ADD COLUMN "sftpPassword" TEXT,
  ADD COLUMN "sftpPrivateKey" TEXT,
  ADD COLUMN "sftpPath" TEXT,
  ADD COLUMN "sftpHostKey" TEXT;
