import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Every backup written before this column keeps NULL, which the restore reads as "legacy": restored as found, nothing to verify against. */
describe("the backup format column", () => {
  const migration = readFileSync(join(__dirname, "../../prisma/migrations/20261212123000_backup_format/migration.sql"), "utf8");
  const schema = readFileSync(join(__dirname, "../../prisma/schema.prisma"), "utf8");

  it("is added as a nullable column with no default and no backfill, so every existing row gets NULL", () => {
    expect(migration).toContain('ALTER TABLE "Backup" ADD COLUMN "format" INTEGER;');
    expect(migration).not.toMatch(/DEFAULT|NOT NULL|UPDATE /i);
  });

  it("is an optional Int in the schema, on the logical backup only", () => {
    const backup = /model Backup \{[\s\S]*?\n\}/.exec(schema)![0];
    expect(backup).toMatch(/\n\s+format\s+Int\?\n/);
    expect(/model BaseBackup \{[\s\S]*?\n\}/.exec(schema)![0]).not.toMatch(/\n\s+format\s/);
  });

  it("gives a restore row a nullable note, empty on every earlier row", () => {
    expect(migration).toContain('ALTER TABLE "Restore" ADD COLUMN "note" TEXT;');
    expect(/model Restore \{[\s\S]*?\n\}/.exec(schema)![0]).toMatch(/\n\s+note\s+String\?/);
  });
});
