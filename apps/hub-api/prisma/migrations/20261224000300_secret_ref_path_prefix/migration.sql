-- Whole-path secret bindings (NULL for every existing row: one variable per binding)
ALTER TABLE "SecretRef" ADD COLUMN "pathPrefix" TEXT;
