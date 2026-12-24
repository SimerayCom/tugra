import { describe, expect, it } from "vitest";
import { ICON_ACCEPT, SVG_MAX_BYTES, SvgIconError, prepareSvg, readSvgFile, svgErrorKey } from "./svg-icon";

const svg = (body: string, attrs = 'viewBox="0 0 24 12"') => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attrs}>${body}</svg>`;
const problem = (text: string): string | null => {
  try {
    prepareSvg(text);
    return null;
  } catch (e) {
    return e instanceof SvgIconError ? e.problem : "other";
  }
};

describe("prepareSvg", () => {
  it("gives a viewBox-only SVG a pixel size with the same aspect ratio", () => {
    const out = prepareSvg(svg('<path d="M0 0h24v12z"/>'));
    expect([out.width, out.height]).toEqual([512, 256]);
    expect(out.markup).toContain('width="512"');
    expect(out.markup).toContain('height="256"');
  });

  it("adds a viewBox in pixels to an SVG that only has a width and height", () => {
    const out = prepareSvg(svg("<circle r='1'/>", 'width="10mm" height="20mm"'));
    expect([out.width, out.height]).toEqual([256, 512]);
    expect(out.markup).toMatch(/viewBox="0 0 37\.79\d* 75\.59\d*"/);
  });

  it("accepts an Inkscape file that remembers a Windows path", () => {
    expect(problem(svg('<rect/>', 'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" viewBox="0 0 24 12" inkscape:export-filename="C:\\\\Users\\\\me\\\\logo.png"'))).toBeNull();
  });

  it("keeps fragment references and embedded raster images", () => {
    expect(problem(svg('<defs><linearGradient id="g"/></defs><rect fill="url(#g)"/><use href="#g"/><image xlink:href="data:image/png;base64,AAAA"/>'))).toBeNull();
  });

  it.each([
    ["a DOCTYPE", `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${svg("")}`],
    ["an entity", `<!DOCTYPE svg [<!ENTITY a "b">]>${svg("")}`],
    ["a stylesheet instruction", `<?xml-stylesheet href="https://example.com/a.css"?>${svg("")}`],
    ["a script", svg("<script>alert(1)</script>")],
    ["foreignObject", svg("<foreignObject><div/></foreignObject>")],
    ["an event attribute", svg('<rect onload="alert(1)"/>')],
    ["an outside link", svg('<a xlink:href="https://example.com"><rect/></a>')],
    ["an outside image", svg('<image href="//example.com/a.png"/>')],
    ["a nested SVG data image", svg('<image href="data:image/svg+xml;base64,AAAA"/>')],
    ["an outside url() in an attribute", svg('<rect fill="url(https://example.com/a.svg#g)"/>')],
    ["an outside url() in a style element", svg("<style>rect{fill:url('https://example.com/x')}</style>")],
    ["an import in a style element", svg('<style>@import "https://example.com/a.css";</style>')],
    ["an escaped url() in a style attribute", svg('<rect style="fill:u\\72l(https://example.com)"/>')],
    ["an escaped url() in a presentation attribute", svg('<rect fill="u\\72l(https://example.com)"/>')],
    ["an image-set()", svg('<rect style="fill:image-set(\'https://example.com/a.png\' 1x)"/>')],
    ["an animated link", svg('<image><set attributeName="xlink:href" to="https://example.com/a.png"/></image>')],
  ])("refuses %s", (_what, text) => {
    expect(problem(text)).toBe("unsafe");
  });

  it.each([
    ["not SVG", "<html><body/></html>"],
    ["broken XML", "<svg"],
    ["no size at all", svg("", "")],
  ])("cannot read %s", (_what, text) => {
    expect(problem(text)).toBe("unreadable");
  });
});

describe("readSvgFile", () => {
  it("refuses a file over the size cap", async () => {
    const big = new File(["x".repeat(SVG_MAX_BYTES + 1)], "big.svg", { type: "image/svg+xml" });
    await expect(readSvgFile(big)).rejects.toMatchObject({ problem: "tooLarge" });
  });

  it("names a message for each refusal and accepts SVG in the file picker", () => {
    expect(svgErrorKey(new SvgIconError("unsafe"))).toBe("identity.svgUnsafe");
    expect(svgErrorKey(new Error("decode"))).toBeNull();
    expect(ICON_ACCEPT).toContain("image/svg+xml");
  });
});
