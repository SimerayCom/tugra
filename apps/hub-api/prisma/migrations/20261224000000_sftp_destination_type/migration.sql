-- SFTP backup destinations. A new enum value cannot be used in the transaction that adds it, so it has a migration of its own.
ALTER TYPE "DestType" ADD VALUE IF NOT EXISTS 'SFTP';
