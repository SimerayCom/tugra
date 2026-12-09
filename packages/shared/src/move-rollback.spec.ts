import { ROLLBACK_REMAINING_KINDS, parseRemaining, rollbackReport, rollbackSteps, type RollbackRemainingItem } from "./move-rollback";

describe("rollbackSteps", () => {
  const items: RollbackRemainingItem[] = [
    { kind: "staging", server: "beta", name: "/etc/tugra/app-moves/ckmove1" },
    { kind: "volume", server: "beta", name: "tugra_appv_x_data" },
    { kind: "container", server: "beta", name: "tugra_x" },
    { kind: "app_not_restarted", server: "alpha", name: "tugra_x" },
  ];

  it("orders the steps the way a person should do them: bring the app back, remove what is in its way, then the leftovers", () => {
    expect(rollbackSteps(items).map((s) => s.code)).toEqual(["app_not_restarted", "container", "volume", "staging"]);
  });

  it("generates a command per item that names a safe object, on the server the item is on", () => {
    expect(rollbackSteps(items)).toEqual([
      { code: "app_not_restarted", server: "alpha", name: "tugra_x", command: "" }, // started from the app's page
      { code: "container", server: "beta", name: "tugra_x", command: "docker rm -f tugra_x" },
      { code: "volume", server: "beta", name: "tugra_appv_x_data", command: "docker volume rm tugra_appv_x_data" },
      { code: "staging", server: "beta", name: "/etc/tugra/app-moves/ckmove1", command: "rm -rf /etc/tugra/app-moves/ckmove1" },
    ]);
  });

  it("never puts a name with shell characters, or a path outside the staging root, into a command", () => {
    const steps = rollbackSteps([
      { kind: "volume", server: "a", name: "x; rm -rf /" },
      { kind: "container", server: "a", name: "$(reboot)" },
      { kind: "staging", server: "a", name: "/etc/tugra/app-moves/../../root" },
      { kind: "staging", server: "a", name: "/home/user" },
    ]);
    expect(steps.every((s) => s.command === "")).toBe(true);
  });

  it("lists an item once and keeps database and link items without a command (they are done on their pages)", () => {
    const s = rollbackSteps([
      { kind: "db_copy", name: "orders" },
      { kind: "db_copy", name: "orders" },
      { kind: "app_link", name: "shop: DATABASE_URL" },
    ]);
    expect(s).toHaveLength(2);
    expect(s.every((x) => x.command === "")).toBe(true);
  });
});

describe("rollbackReport / parseRemaining", () => {
  it("is null when nothing remains and carries the items and their steps otherwise", () => {
    expect(rollbackReport([])).toBeNull();
    const r = rollbackReport([{ kind: "container", server: "beta", name: "tugra_x" }]);
    expect(r?.remaining).toHaveLength(1);
    expect(r?.steps[0].command).toBe("docker rm -f tugra_x");
  });

  it("reads a stored value defensively: unknown kinds and junk are dropped", () => {
    expect(parseRemaining([{ kind: "volume", name: "v", server: "s", extra: 1 }, { kind: "nonsense" }, null, "x"])).toEqual([{ kind: "volume", server: "s", name: "v" }]);
    expect(parseRemaining("nope")).toEqual([]);
    expect(ROLLBACK_REMAINING_KINDS.length).toBeGreaterThan(5);
  });
});
