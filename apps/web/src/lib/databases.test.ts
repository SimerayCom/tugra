import { describe, it, expect } from "vitest";
import { dbColor, dbStatusLabel, isDbTransitional, defaultPort, engineLabel, engineSupportsBackup, fromDatetimeLocal, toDatetimeLocal } from "./databases";

describe("database helpers", () => {
  it("maps db status to a color", () => {
    expect(dbColor("RUNNING")).toContain("--c-g");
    expect(dbColor("FAILED")).toContain("--c-r");
    expect(dbColor("STOPPED")).toContain("--c-am");
    expect(dbColor("NEW")).toContain("--c-tx3");
    expect(dbColor("PROVISIONING")).toContain("--c-run");
    expect(dbColor("STARTING")).toContain("--c-run");
    expect(dbColor("SOMETHING_ELSE")).toContain("--c-tx3");
    expect(isDbTransitional("NEW")).toBe(true);
    expect(isDbTransitional("RUNNING")).toBe(false);
  });

  it("labels engines and gives their default ports", () => {
    expect(engineLabel("POSTGRES")).toBe("PostgreSQL");
    expect(engineLabel("MONGO")).toBe("MongoDB");
    expect(engineLabel("MARIADB")).toBe("MariaDB");
    expect(engineLabel("CLICKHOUSE")).toBe("ClickHouse");
    expect(defaultPort("POSTGRES")).toBe(5432);
    expect(defaultPort("REDIS")).toBe(6379);
    expect(defaultPort("CLICKHOUSE")).toBe(9000);
  });

  it("every engine now supports backup (incl. Dragonfly + ClickHouse) — except libSQL", () => {
    expect(engineSupportsBackup("MARIADB")).toBe(true);
    expect(engineSupportsBackup("KEYDB")).toBe(true);
    expect(engineSupportsBackup("DRAGONFLY")).toBe(true);
    expect(engineSupportsBackup("CLICKHOUSE")).toBe(true);
    expect(engineSupportsBackup("LIBSQL")).toBe(false);
  });

  it("maps libSQL's label + HTTP port", () => {
    expect(engineLabel("LIBSQL")).toBe("libSQL");
    expect(defaultPort("LIBSQL")).toBe(8080);
  });
});

describe("point-in-time picker values", () => {
  it("are read and written on the clock of the given zone", () => {
    const d = fromDatetimeLocal("2026-11-27T15:30:10", "Europe/Istanbul")!;
    expect(d.toISOString()).toBe("2026-11-27T12:30:10.000Z");
    expect(toDatetimeLocal(d, "Asia/Tokyo")).toBe("2026-11-27T21:30:10");
    expect(fromDatetimeLocal("", "UTC")).toBeNull();
    expect(fromDatetimeLocal("garbage", "UTC")).toBeNull();
  });
});

describe("dbStatusLabel", () => {
  it("a database that was never started says so, in a color that claims no progress", () => {
    const t = (k: string) => (k === "databases.notStarted" ? "Not started" : k === "common.status.RUNNING" ? "Running" : k);
    expect(dbStatusLabel(t, "NEW")).toBe("Not started");
    expect(dbStatusLabel(t, "RUNNING")).toBe("Running");
    expect(dbStatusLabel(t, "SOMETHING_ELSE")).toBe("SOMETHING_ELSE");
    expect(dbColor("NEW")).not.toBe(dbColor("PROVISIONING"));
  });
});
