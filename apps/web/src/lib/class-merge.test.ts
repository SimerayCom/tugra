import { describe, expect, it } from "vitest";
import { cn } from "./cn";

describe("cn", () => {
  it("lets the caller's class win over the part's own one for the same property", () => {
    expect(cn("h-9 px-2.5 text-sm", "h-auto px-3")).toBe("text-sm h-auto px-3");
    expect(cn("bg-primary text-primary-foreground", "bg-(--c-danger-fill) text-(--c-on-danger)")).toBe("bg-(--c-danger-fill) text-(--c-on-danger)");
  });

  it("keeps classes of other states, other properties and the ones it does not know", () => {
    expect(cn("bg-card dark:bg-input/30", "bg-muted")).toBe("dark:bg-input/30 bg-muted");
    expect(cn("text-xs", "text-destructive")).toBe("text-xs text-destructive");
    expect(cn("tg-btn", false, undefined, "tg-hint")).toBe("tg-btn tg-hint");
  });

  it("a wide padding drops the narrow ones before it, never after it", () => {
    expect(cn("px-2 pt-1", "p-4")).toBe("p-4");
    expect(cn("p-4", "pt-1")).toBe("p-4 pt-1");
  });
});
