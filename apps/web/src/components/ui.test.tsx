import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { FolderTree } from "lucide-react";
import { Btn, EmptyState, Badge, ActivitySpinner, LinkBtn, StatusPill } from "./ui";

afterEach(cleanup);

describe("Badge", () => {
  it("defaults to the muted tone", () => {
    render(<Badge>system</Badge>);
    const el = screen.getByText("system");
    expect(el.dataset.tone).toBe("muted");
    expect(el.className).toContain("text-muted-foreground");
  });

  it("paints the danger tone from the red token (for Exit/OOM)", () => {
    render(<Badge tone="danger">Exit 137</Badge>);
    const el = screen.getByText("Exit 137");
    expect(el.className).toContain("text-destructive");
    expect(el.className).toContain("bg-destructive/");
  });

  it("paints warn (amber) and ok (green) tones", () => {
    render(
      <>
        <Badge tone="warn">Restarts 3</Badge>
        <Badge tone="ok">running</Badge>
      </>,
    );
    expect(screen.getByText("Restarts 3").className).toContain("text-warning");
    expect(screen.getByText("running").className).toContain("text-success");
  });
});

describe("EmptyState", () => {
  it("renders plain children as the description (backward compatible)", () => {
    render(<EmptyState>No projects yet.</EmptyState>);
    expect(screen.getByText("No projects yet.")).toBeTruthy();
  });

  it("renders a title and description together", () => {
    render(<EmptyState title="No projects yet">Create your first project.</EmptyState>);
    expect(screen.getByText("No projects yet")).toBeTruthy();
    expect(screen.getByText("Create your first project.")).toBeTruthy();
  });

  it("renders an icon when one is given", () => {
    const { container } = render(<EmptyState icon={FolderTree} title="Empty" />);
    expect(container.querySelector("svg")).toBeTruthy();
  });

  it("renders an action/CTA when provided", () => {
    render(<EmptyState title="Empty" action={<button>Add server</button>} />);
    expect(screen.getByText("Add server")).toBeTruthy();
  });
});

describe("Btn", () => {
  it("defaults to type=button so it does not submit a surrounding form", () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const onClick = vi.fn();
    render(
      <form onSubmit={onSubmit}>
        <Btn onClick={onClick}>Go</Btn>
      </form>,
    );
    fireEvent.click(screen.getByText("Go"));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled(); // no double-fire
  });

  it("submits the form when type=submit is set explicitly", () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Btn type="submit">Save</Btn>
      </form>,
    );
    fireEvent.click(screen.getByText("Save"));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("loading marks the button busy + disabled, swaps the icon for a spinner, and blocks clicks", () => {
    const onClick = vi.fn();
    const { container } = render(<Btn icon={FolderTree} loading onClick={onClick}>Deploying</Btn>);
    const btn = screen.getByRole("button", { name: /deploying/i });
    expect(btn.getAttribute("aria-busy")).toBe("true");
    expect(btn).toHaveProperty("disabled", true);
    expect(container.querySelector("svg")).toBeNull(); // lucide icon replaced by the spinner span
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled(); // disabled while loading
  });

  it("iconTone tints only the leading icon on a ghost button", () => {
    const { container } = render(<Btn variant="ghost" icon={FolderTree} iconTone="success">Start</Btn>);
    const svg = container.querySelector("svg") as SVGElement;
    expect(svg).toBeTruthy();
    expect(svg.style.color).toContain("--c-g"); // success → green token
  });

  it("ignores iconTone on a solid fill so the icon keeps the fill's contrast colour", () => {
    // Amber on the gold primary fill (or red on the danger fill) made the icon vanish.
    const { container } = render(
      <>
        <Btn icon={FolderTree} iconTone="warn">Restart</Btn>
        <Btn variant="danger" icon={FolderTree} iconTone="danger">Stop</Btn>
      </>,
    );
    const svgs = Array.from(container.querySelectorAll("svg")) as SVGElement[];
    expect(svgs).toHaveLength(2);
    for (const svg of svgs) expect(svg.style.color).toBe(""); // inherits currentColor (--c-on-a / --c-on-danger)
  });
});

describe("Btn looks", () => {
  it("tells the four variants apart, so a confirmed destructive step stays solid red", () => {
    render(
      <>
        <Btn>Save</Btn>
        <Btn variant="ghost">Cancel</Btn>
        <Btn variant="danger">Delete</Btn>
        <Btn variant="dangerGhost">Remove</Btn>
        <LinkBtn href="/new">New</LinkBtn>
      </>,
    );
    const cls = (name: string) => screen.getByText(name).className;
    expect(cls("Save")).toContain("bg-primary");
    expect(cls("Cancel")).not.toContain("bg-primary");
    expect(cls("Delete")).toContain("bg-(--c-danger-fill)");
    expect(cls("Delete")).not.toContain("bg-primary");
    expect(cls("Remove")).toContain("text-destructive");
    expect(cls("New")).toContain("bg-primary");
  });

  it("gives every quiet button a readable label: the ink of the gold default stays on the gold", () => {
    render(
      <>
        <Btn>Save</Btn>
        <Btn variant="ghost">Cancel</Btn>
        <Btn variant="danger">Delete</Btn>
        <Btn variant="dangerGhost">Remove</Btn>
        <LinkBtn href="/x" variant="ghost">Open</LinkBtn>
      </>,
    );
    const ink = (name: string) => screen.getByText(name).className.split(" ").filter((c) => /^text-(primary-foreground|foreground|destructive|\(--c-on-danger\))$/.test(c));
    expect(ink("Save")).toEqual(["text-primary-foreground"]);
    expect(ink("Cancel")).toEqual(["text-foreground"]);
    expect(ink("Open")).toEqual(["text-foreground"]);
    expect(ink("Delete")).toEqual(["text-(--c-on-danger)"]);
    expect(ink("Remove")).toEqual(["text-destructive"]);
  });

  it("keeps the reason of a disabled button reachable for the pointer", () => {
    render(<Btn disabled title="The app is being moved">Roll back</Btn>);
    const own = screen.getByRole("button").className.split(" ").filter((c) => !c.startsWith("[&_svg]")); // its icons may let the pointer through
    expect(own.join(" ")).not.toContain("pointer-events-none");
  });
});

describe("StatusPill", () => {
  it("turns the colour of a status helper into the tone of the badge", () => {
    for (const [color, tone] of [["var(--c-g)", "success"], ["var(--c-run)", "run"], ["var(--c-am)", "warning"], ["var(--c-r)", "danger"], ["var(--c-tx3)", "neutral"]]) {
      render(<StatusPill label={tone} color={color} />);
      expect(screen.getByText(tone).dataset.tone).toBe(tone);
    }
  });

  it("shows a spinner instead of the dot while something runs", () => {
    render(<StatusPill label="Deploying" color="var(--c-run)" busy />);
    expect(screen.getByTestId("activity-spinner").className).toContain("tg-activity-spin");
  });
});

describe("ActivitySpinner", () => {
  it("carries the class the reduced-motion rule stops it by", () => {
    render(<ActivitySpinner />);
    expect(screen.getByTestId("activity-spinner").className).toBe("tg-activity-spin");
  });
});
