-- Recovery codes belong to one 2FA enrollment.
ALTER TABLE "TwoFactorRecoveryCode" ADD COLUMN "enrollmentVersion" INTEGER NOT NULL DEFAULT 0;
UPDATE "TwoFactorRecoveryCode" c SET "enrollmentVersion" = u."twoFaEnrollVersion" FROM "User" u WHERE c."userId" = u.id;
