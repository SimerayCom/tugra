-- The images an app move carried for a compose app, kept for every later deploy on that server (see compose-carry.ts). Additive and reversible.
-- Reverse: ALTER TABLE "Application" DROP COLUMN "composeCarry";
ALTER TABLE "Application" ADD COLUMN "composeCarry" JSONB;
