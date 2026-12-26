import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { I18nProvider } from "../i18n/provider";
import { CopyBox, NoteBox, ProblemRow, SeverityMark, type Severity } from "./status-parts";
import { ToastProvider } from "./toast";

afterEach(cleanup);
const show = (ui: React.ReactNode) => render(<I18nProvider><ToastProvider>{ui}</ToastProvider></I18nProvider>);

describe("SeverityMark", () => {
  it.each([["danger", "Problem"], ["warn", "Warning"], ["unknown", "Could not check"], ["run", "In progress"], ["ok", "OK"]] as Array<[Severity, string]>)("says %s in a word", (severity, word) => {
    const { container } = show(<SeverityMark severity={severity} />);
    expect(container.textContent).toBe(word);
  });

  it("draws running work with a spinner in its own color, and unknown never in green", () => {
    const { container } = show(<><SeverityMark severity="run" /><SeverityMark severity="unknown" /></>);
    const run = container.querySelector<HTMLElement>('[data-severity="run"]')!;
    expect(run.style.color).toBe("var(--c-run)");
    expect(run.querySelector('[data-testid="activity-spinner"]')).toBeTruthy();
    expect(container.querySelector<HTMLElement>('[data-severity="unknown"]')!.style.color).not.toBe("var(--c-g)");
  });
});

describe("ProblemRow", () => {
  it("shows how bad, which one, the sentence and the action", () => {
    show(<ul><ProblemRow severity="warn" label="Late" name="orders-db" action={<button>Fix</button>}>Last backup is 3 days old.</ProblemRow></ul>);
    const row = screen.getByRole("listitem");
    expect(row.textContent).toContain("Late");
    expect(row.textContent).toContain("orders-db");
    expect(row.textContent).toContain("Last backup is 3 days old.");
    expect(screen.getByRole("button", { name: "Fix" })).toBeTruthy();
  });
});

describe("NoteBox and CopyBox", () => {
  it("keeps the note's words in the text color", () => {
    show(<NoteBox tone="warn" title="Before you start">Traffic may cost money.</NoteBox>);
    const note = screen.getByRole("note", { name: "Warning" });
    expect(note.style.color).toBe("var(--c-tx2)");
  });

  it("shows the whole value, wrapped", () => {
    const value = "bash /opt/tugra/scripts/update.sh --restore /opt/tugra/backups/a-very-long-name-that-does-not-fit-on-a-phone";
    const { container } = show(<CopyBox label="Command" value={value} />);
    const code = container.querySelector("code")!;
    expect(code.textContent).toBe(value);
    expect(code.style.whiteSpace).toBe("pre-wrap");
    expect(code.style.textOverflow).toBe("");
    expect(screen.getByRole("group", { name: "Command" })).toBeTruthy();
  });
});
