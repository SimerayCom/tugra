-- What an in-place takeover switched off on Coolify's side, the guard and pins it left on the box, and what blocks the switch.
ALTER TABLE "CoolifyTakeover" ADD COLUMN "coolifySide" JSONB NOT NULL DEFAULT '{}';
