/** SVG uploads are turned into a PNG in the browser; the hub stores PNG only. This file holds the checks made before an SVG is drawn.
 *  The text is only parsed into a detached document: it is never put into the page and never sent or stored. */

export const ICON_ACCEPT = "image/png,image/jpeg,image/webp,image/svg+xml,.svg";
export const SVG_MAX_BYTES = 512 * 1024;
/** Longer side the SVG is drawn at before it is scaled down to the icon. */
const RASTER_SIDE = 512;
const SVG_NS = "http://www.w3.org/2000/svg";

export type SvgProblem = "tooLarge" | "unsafe" | "unreadable";

export class SvgIconError extends Error {
  constructor(readonly problem: SvgProblem) {
    super(problem);
    this.name = "SvgIconError";
  }
}

/** Literal keys, one per problem. */
const PROBLEM_KEY: Record<SvgProblem, string> = {
  tooLarge: "identity.svgTooLarge",
  unsafe: "identity.svgUnsafe",
  unreadable: "identity.svgUnreadable",
};

/** The message key of a refused SVG, or null for any other error. */
export const svgErrorKey = (e: unknown): string | null => (e instanceof SvgIconError ? PROBLEM_KEY[e.problem] : null);

export const isSvgFile = (file: File): boolean => file.type === "image/svg+xml" || /\.svg$/i.test(file.name);

/** A reference that stays inside the file: a fragment, or an embedded raster image. */
const isLocalRef = (value: string): boolean => {
  const v = value.trim();
  return v === "" || v.startsWith("#") || /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(v);
};

const hasOutsideUrl = (css: string): boolean =>
  /@import|image-set\s*\(/i.test(css) || Array.from(css.matchAll(/url\(\s*["']?([^"')]*)/gi)).some((m) => !isLocalRef(m[1] ?? ""));

const EDITOR_NS = new Set(["http://www.inkscape.org/namespaces/inkscape", "http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"]);

function isUnsafeElement(el: Element): boolean {
  const tag = el.localName.toLowerCase();
  if (["script", "foreignobject", "iframe", "object", "embed"].includes(tag)) return true;
  const named = (el.getAttribute("attributeName") ?? "").trim().toLowerCase();
  if (named === "href" || named === "xlink:href") return true; // <set> and <animate> could point a link outside
  // a backslash can spell url() in another way, and presentation attributes (fill, filter, ...) are read as CSS too
  if (tag === "style" && (hasOutsideUrl(el.textContent ?? "") || (el.textContent ?? "").includes("\\"))) return true;
  return Array.from(el.attributes).some((a) => {
    const name = a.localName.toLowerCase();
    if (name.startsWith("on") || a.name.toLowerCase() === "xml:base") return true;
    // an editor's own notes (Inkscape keeps a Windows export path there) are no part of the drawing
    if (EDITOR_NS.has(a.namespaceURI ?? "")) return false;
    if (name === "href" || name === "src") return !isLocalRef(a.value);
    return a.value.includes("\\") || hasOutsideUrl(a.value);
  });
}

const PX_PER: Record<string, number> = { "": 1, px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, em: 16, ex: 8 };

/** A width/height attribute in pixels; null when absent, relative (%) or not positive. */
function lengthPx(value: string | null): number | null {
  const m = /^\s*\+?(\d*\.?\d+(?:e[+-]?\d+)?)\s*(px|pt|pc|mm|cm|in|em|ex)?\s*$/i.exec(value ?? "");
  if (!m) return null;
  const n = Number(m[1]) * (PX_PER[(m[2] ?? "").toLowerCase()] ?? 1);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Check an SVG and give it an explicit pixel size (a file with only a viewBox has none). Throws SvgIconError. Pure. */
export function prepareSvg(text: string): { markup: string; width: number; height: number } {
  if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(text)) throw new SvgIconError("unsafe");
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const root = doc.documentElement;
  if (doc.getElementsByTagName("parsererror").length > 0 || root.localName !== "svg" || root.namespaceURI !== SVG_NS) throw new SvgIconError("unreadable");
  if ([root, ...Array.from(root.getElementsByTagName("*"))].some(isUnsafeElement)) throw new SvgIconError("unsafe");

  const box = (root.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const hasBox = box.length === 4 && box.every(Number.isFinite) && box[2]! > 0 && box[3]! > 0;
  const w = hasBox ? box[2]! : lengthPx(root.getAttribute("width"));
  const h = hasBox ? box[3]! : lengthPx(root.getAttribute("height"));
  if (!w || !h) throw new SvgIconError("unreadable");
  const scale = RASTER_SIDE / Math.max(w, h);
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  if (!hasBox) root.setAttribute("viewBox", `0 0 ${w} ${h}`);
  root.setAttribute("width", String(width));
  root.setAttribute("height", String(height));
  return { markup: new XMLSerializer().serializeToString(root), width, height };
}

/** Read an uploaded SVG file (size cap first) and prepare it. */
export async function readSvgFile(file: File): Promise<{ markup: string; width: number; height: number }> {
  if (file.size > SVG_MAX_BYTES) throw new SvgIconError("tooLarge");
  const text = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new SvgIconError("unreadable"));
    reader.readAsText(file);
  });
  return prepareSvg(text);
}
