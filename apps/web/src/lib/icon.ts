import { dominantColor } from "./color";
import { SvgIconError, isSvgFile, readSvgFile } from "./svg-icon";

interface LoadedIcon {
  img: HTMLImageElement;
  width: number;
  height: number;
  svg: boolean;
}

/** Decode an upload through an <img> (scripts and outside references do not run or load there). The object URL is revoked here. */
async function loadIcon(file: File): Promise<LoadedIcon> {
  const svg = isSvgFile(file) ? await readSvgFile(file) : null;
  const url = URL.createObjectURL(svg ? new Blob([svg.markup], { type: "image/svg+xml" }) : file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(svg ? new SvgIconError("unreadable") : new Error("decode"));
      el.src = url;
    });
    return svg ? { img, width: svg.width, height: svg.height, svg: true } : { img, width: img.width, height: img.height, svg: false };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Draw onto a square: a photo is centre-cropped, an SVG is fitted whole and centred (a logo must not lose its ends). */
function drawSquare(ctx: CanvasRenderingContext2D, { img, width, height, svg }: LoadedIcon, side: number): void {
  if (svg) {
    const scale = side / Math.max(width, height);
    ctx.drawImage(img, (side - width * scale) / 2, (side - height * scale) / 2, width * scale, height * scale);
    return;
  }
  const crop = Math.min(width, height);
  ctx.drawImage(img, (width - crop) / 2, (height - crop) / 2, crop, crop, 0, 0, side, side);
}

/** Turn an image file into a square PNG at the given side, returned as a base64 string (no data: prefix).
 *  Shared by every entity's icon upload (app/project/team/database) so cropping/encoding is identical. */
export async function cropToPngBase64(file: File, side: number): Promise<string> {
  const icon = await loadIcon(file);
  if (!Math.min(icon.width, icon.height)) throw new Error("empty");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = side;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no-canvas");
  ctx.imageSmoothingQuality = "high"; // the default "low" aliases badly downscaling a large photo to 128px
  drawSquare(ctx, icon, side);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("encode");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/** Suggest a "#rrggbb" accent for an uploaded icon: the image is drawn onto a small canvas and its dominant
 *  colour taken by median-cut quantisation (see lib/color). Null when the image has no usable colour or the
 *  canvas can't be read (callers just skip the suggestion). */
export async function suggestColorFromImage(file: File): Promise<string | null> {
  try {
    const icon = await loadIcon(file);
    if (!icon.width || !icon.height) return null;
    const side = 48; // plenty for a dominant colour; keeps the pixel pass tiny
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = side;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    drawSquare(ctx, icon, side);
    return dominantColor(ctx.getImageData(0, 0, side, side).data);
  } catch {
    return null;
  }
}
