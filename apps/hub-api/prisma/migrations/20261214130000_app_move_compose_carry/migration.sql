-- Which move-owned image ref each service of a compose app runs from on the target (set by the move, read by its deploy). Additive and reversible.
-- Reverse: ALTER TABLE "AppMove" DROP COLUMN "composeCarry";
ALTER TABLE "AppMove" ADD COLUMN "composeCarry" JSONB;
