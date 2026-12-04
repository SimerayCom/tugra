import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { ResourceIcon } from "./resource-icon";

afterEach(cleanup);
const FB = <span data-testid="fallback">fb</span>;
const srcs = (c: HTMLElement) => Array.from(c.querySelectorAll("img")).map((i) => i.getAttribute("src"));
// the image from the network (an upload, a favicon): drawn over the local icon, shown once it has loaded
const remote = (c: HTMLElement) => c.querySelector("img[data-ready]") as HTMLImageElement | null;

describe("ResourceIcon", () => {
  it("shows the uploaded icon first, even over a picked icon", () => {
    const { container } = render(<ResourceIcon iconUrl="/api/v1/apps/a/icon?v=1" iconKey="redis" faviconUrl="/fav" image="postgres:16" fallback={FB} />);
    expect(remote(container)?.getAttribute("src")).toBe("/api/v1/apps/a/icon?v=1");
    fireEvent.load(remote(container)!);
    expect(srcs(container)).toEqual(["/api/v1/apps/a/icon?v=1"]);
  });

  it("shows the picked icon before the favicon and the image brand", () => {
    const { container } = render(<ResourceIcon iconKey="redis" faviconUrl="/fav" image="postgres:16" fallback={FB} />);
    expect(srcs(container)).toEqual(["/icons/redis.svg"]);
  });

  it("ignores a picked key that is not in the set", () => {
    const { container } = render(<ResourceIcon iconKey="../../x" image="postgres:16" fallback={FB} />);
    expect(srcs(container)).toEqual(["/icons/postgresql.svg"]);
  });

  it("uses the site favicon before the image brand and the catalog brand", () => {
    const { container } = render(<ResourceIcon faviconUrl="/api/v1/apps/a/favicon?v=x.com" image="postgres:16" brand={{ slug: "wordpress" }} fallback={FB} />);
    fireEvent.load(remote(container)!);
    expect(srcs(container)).toEqual(["/api/v1/apps/a/favicon?v=x.com"]);
  });

  it("falls through to the image brand when the favicon fails to load", () => {
    const { container } = render(<ResourceIcon faviconUrl="/fav" image="docker.io/library/postgres:16-alpine" fallback={FB} />);
    fireEvent.error(remote(container)!);
    expect(srcs(container)).toEqual(["/icons/postgresql.svg"]);
  });

  it("falls through to the catalog brand, then to the fallback", () => {
    const { container } = render(<ResourceIcon faviconUrl="/fav" image="ghcr.io/acme/api" brand={{ logo: "wordpress", slug: "wp" }} fallback={FB} />);
    fireEvent.error(remote(container)!);
    expect(srcs(container)).toEqual(["/icons/wordpress.svg"]);
    cleanup();
    render(<ResourceIcon faviconUrl="/fav" image="ghcr.io/acme/api" fallback={FB} />);
    fireEvent.error(document.querySelector("img[data-ready]")!);
    expect(screen.getByTestId("fallback")).toBeInTheDocument();
  });

  it("retries an uploaded icon when its URL changes after a failure", () => {
    const { container, rerender } = render(<ResourceIcon iconUrl="/i?v=1" fallback={FB} />);
    fireEvent.error(remote(container)!);
    expect(screen.getByTestId("fallback")).toBeInTheDocument();
    rerender(<ResourceIcon iconUrl="/i?v=2" fallback={FB} />);
    expect(remote(container)?.getAttribute("src")).toBe("/i?v=2");
  });

  it("renders every image at a fixed size and lazily, so a list does not shift", () => {
    const { container } = render(<ResourceIcon faviconUrl="/fav" size={22} fallback={FB} />);
    const img = remote(container)!;
    expect(img.getAttribute("width")).toBe("22");
    expect(img.getAttribute("height")).toBe("22");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.style.width).toBe("22px");
    cleanup();
    const brand = render(<ResourceIcon image="redis:7" size={22} fallback={FB} />).container.querySelector("img")!;
    expect(brand.getAttribute("loading")).toBe("lazy");
    expect(brand.getAttribute("width")).toBe("22");
  });

  it("draws the local icon at once and swaps to the favicon only once it has loaded", () => {
    const { container } = render(<ResourceIcon faviconUrl="/fav" fallback={FB} />);
    // before the favicon arrives: the fallback is on screen, the favicon is there but invisible
    expect(screen.getByTestId("fallback")).toBeInTheDocument();
    expect(remote(container)!.style.opacity).toBe("0");
    fireEvent.load(remote(container)!);
    expect(screen.queryByTestId("fallback")).toBeNull();
    expect(remote(container)!.style.opacity).toBe("1");
  });
});

describe("InitialsIcon", () => {
  it("takes the first letters of the first two words, and keeps one colour per name", async () => {
    const { initialsOf, hueOf } = await import("./resource-icon");
    expect(initialsOf("simeray-api")).toBe("SA");
    expect(initialsOf("Pinnle Website")).toBe("PW");
    expect(initialsOf("dosekit")).toBe("DO");
    expect(initialsOf("  ")).toBe("?");
    expect(hueOf("pinnle")).toBe(hueOf("pinnle"));
  });
});
