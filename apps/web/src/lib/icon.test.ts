import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cropToPngBase64 } from "./icon";

const draw = vi.fn();
const made: Blob[] = [];
const revoke = vi.fn();

beforeEach(() => {
  made.length = 0;
  // jsdom decodes no images and has no canvas: the load succeeds at once and the draw call is recorded
  vi.stubGlobal(
    "Image",
    class {
      width = 0;
      height = 0;
      onload: (() => void) | null = null;
      set src(_url: string) {
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  URL.createObjectURL = vi.fn((b: Blob) => (made.push(b), "blob:x"));
  URL.revokeObjectURL = revoke;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D);
  HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) {
    cb({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer } as unknown as Blob);
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  draw.mockClear();
  revoke.mockClear();
});

const file = (body: string) => new File([`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12">${body}</svg>`], "logo.svg", { type: "image/svg+xml" });

describe("cropToPngBase64 with an SVG", () => {
  it("draws the whole picture centred, sends PNG bytes and revokes the object URL", async () => {
    expect(await cropToPngBase64(file("<rect/>"), 128)).toBe(btoa("\x01\x02\x03"));
    expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 32, 128, 64);
    expect(made[0]!.type).toBe("image/svg+xml");
    expect(revoke).toHaveBeenCalledWith("blob:x");
  });

  it("never decodes an SVG with a script", async () => {
    await expect(cropToPngBase64(file("<script/>"), 128)).rejects.toMatchObject({ problem: "unsafe" });
    expect(made).toHaveLength(0);
  });
});
