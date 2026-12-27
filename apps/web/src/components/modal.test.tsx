import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { Modal } from "./modal";
import { Btn } from "./ui";

afterEach(cleanup);

function wrap(onClose: () => void) {
  return render(
    <Modal onClose={onClose}>
      <button>first</button>
      <button>last</button>
    </Modal>,
  );
}

describe("Modal", () => {
  it("focuses the first focusable element on open", () => {
    wrap(vi.fn());
    expect(document.activeElement).toBe(screen.getByText("first"));
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    wrap(onClose);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on backdrop mousedown but not on card mousedown", () => {
    const onClose = vi.fn();
    wrap(onClose);
    const dialog = screen.getByRole("dialog");
    fireEvent.mouseDown(dialog); // inside the card → no close
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(dialog.parentElement!); // backdrop → close
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("traps Tab focus within the dialog (wraps last → first)", () => {
    wrap(vi.fn());
    const first = screen.getByText("first");
    const last = screen.getByText("last");
    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  it("wraps Shift+Tab from first → last", () => {
    wrap(vi.fn());
    const first = screen.getByText("first");
    const last = screen.getByText("last");
    first.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("a disabled button is no stop of the trap, first or last", () => {
    render(
      <Modal onClose={vi.fn()}>
        <Btn disabled>back</Btn>
        <Btn>cancel</Btn>
        <Btn>more</Btn>
        <Btn disabled>confirm</Btn>
      </Modal>,
    );
    const cancel = screen.getByRole("button", { name: "cancel" });
    const more = screen.getByRole("button", { name: "more" });
    expect(document.activeElement).toBe(cancel);
    more.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(more);
  });

  it("does not close on Escape when closeOnEsc is false (terminal: ESC is a real key)", () => {
    const onClose = vi.fn();
    render(<Modal onClose={onClose} closeOnEsc={false}><button>only</button></Modal>);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not trap Tab when trapTab is false (terminal: Tab goes to the shell)", () => {
    render(<Modal onClose={vi.fn()} trapTab={false}><button>first</button><button>last</button></Modal>);
    const last = screen.getByText("last");
    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(last); // not wrapped back to first
  });
});
