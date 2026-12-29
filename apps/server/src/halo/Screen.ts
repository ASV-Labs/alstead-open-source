/**
 * Screen coordinate mapper and zero-dependency PNG coordinate ruler overlay.
 *
 * Maps between screenshot pixel space (what the model sees) and macOS global
 * points (what `alstead-halo-hands` acts on), and optionally draws a crisp pixel
 * ruler border on screenshots to improve coordinate grounding for vision models.
 *
 * @module halo/Screen
 */
import type { HaloPoint, HaloRect } from "@alstead/contracts";

import type { ScreenshotResult } from "./NativeHandsProcess.ts";
import { decodePng, encodePng, type DecodedPixels } from "./PixelVerify.ts";

export interface ScreenMapping {
  readonly displayId: number;
  readonly points: HaloRect;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly frameId?: number;
  readonly config?: string;
}

export interface ShotBudget {
  readonly maxLongEdge: number;
  readonly maxPixels: number;
}

export const DEFAULT_SHOT_BUDGET: ShotBudget = { maxLongEdge: 2000, maxPixels: 2_500_000 };
export const QUICK_SHOT_BUDGET: ShotBudget = { maxLongEdge: 2000, maxPixels: 1_100_000 };
export const COMPACT_SHOT_BUDGET: ShotBudget = { maxLongEdge: 1280, maxPixels: 1_050_000 };

/** Scale factor so an image of `w × h` pixels fits the budget. Never upscales. */
export function fitScale(w: number, h: number, budget: ShotBudget = DEFAULT_SHOT_BUDGET): number {
  const long = Math.max(w, h);
  if (long <= 0 || w <= 0 || h <= 0) return 1;
  const byEdge = budget.maxLongEdge / long;
  const byArea = Math.sqrt(budget.maxPixels / (w * h));
  return Math.min(1, byEdge, byArea);
}

function fitSize(
  w: number,
  h: number,
  budget: ShotBudget = DEFAULT_SHOT_BUDGET,
): { readonly width: number; readonly height: number } {
  const s = fitScale(w, h, budget);
  return { width: Math.round(w * s), height: Math.round(h * s) };
}

export class Screen {
  private mapping: ScreenMapping | undefined;

  get last(): ScreenMapping | undefined {
    return this.mapping;
  }

  clear(): void {
    this.mapping = undefined;
  }

  remember(shot: ScreenshotResult): ScreenMapping {
    this.mapping = {
      displayId: shot.displayId,
      points: shot.points,
      width: shot.width,
      height: shot.height,
      scale: shot.scale,
      ...(typeof shot.frameId === "number" ? { frameId: shot.frameId } : {}),
      ...(typeof shot.config === "string" && shot.config.length > 0 ? { config: shot.config } : {}),
    };
    return this.mapping;
  }

  sameConfig(config: string | undefined): boolean {
    const m = this.mapping;
    if (!m?.config || !config) return true;
    return m.config === config;
  }

  /** Screenshot pixel → global macOS point. Throws if no screenshot has been captured yet. */
  toPoints(px: number, py: number): HaloPoint {
    const m = this.mapping;
    if (!m) throw new Error("no screenshot yet: take a screenshot before using coordinates");
    return { x: m.points.x + px / m.scale, y: m.points.y + py / m.scale };
  }

  /** Global macOS point → screenshot pixel of the last captured screenshot. */
  fromPoints(x: number, y: number): HaloPoint {
    const m = this.mapping;
    if (!m) throw new Error("no screenshot yet");
    return { x: (x - m.points.x) * m.scale, y: (y - m.points.y) * m.scale };
  }

  /** Clamped `[x0, y0, x1, y1]` screenshot pixel region → global macOS rect. */
  regionToRect(region: readonly [number, number, number, number]): HaloRect {
    const m = this.mapping;
    if (!m) throw new Error("no screenshot yet: take a screenshot before zooming");
    const [ax, ay, bx, by] = region;
    const x0 = Math.max(0, Math.min(ax, bx));
    const y0 = Math.max(0, Math.min(ay, by));
    const x1 = Math.min(m.width, Math.max(ax, bx));
    const y1 = Math.min(m.height, Math.max(ay, by));
    const a = this.toPoints(x0, y0);
    const b = this.toPoints(x1, y1);
    return { x: a.x, y: a.y, w: Math.max(1, b.x - a.x), h: Math.max(1, b.y - a.y) };
  }
}

// ── Zero-Dependency PNG Coordinate Ruler Overlay ─────────────────────────────

// Crisp 3×5 bitmap font for digits 0–9 (each row is 3 bits, MSB left).
const DIGIT_GLYPHS: Readonly<Record<string, readonly number[]>> = {
  "0": [0b111, 0b101, 0b101, 0b101, 0b111],
  "1": [0b010, 0b110, 0b010, 0b010, 0b111],
  "2": [0b111, 0b001, 0b111, 0b100, 0b111],
  "3": [0b111, 0b001, 0b111, 0b001, 0b111],
  "4": [0b101, 0b101, 0b111, 0b001, 0b001],
  "5": [0b111, 0b100, 0b111, 0b001, 0b111],
  "6": [0b111, 0b100, 0b111, 0b101, 0b111],
  "7": [0b111, 0b001, 0b001, 0b010, 0b010],
  "8": [0b111, 0b101, 0b111, 0b101, 0b111],
  "9": [0b111, 0b101, 0b111, 0b001, 0b111],
};

export function blendPixel(
  img: DecodedPixels,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const idx = (y * img.width + x) * img.channels;
  const inv = 1 - alpha;
  img.data[idx] = Math.round(img.data[idx]! * inv + r * alpha);
  img.data[idx + 1] = Math.round(img.data[idx + 1]! * inv + g * alpha);
  img.data[idx + 2] = Math.round(img.data[idx + 2]! * inv + b * alpha);
}

export function drawDigits(
  img: DecodedPixels,
  text: string,
  startX: number,
  startY: number,
  r: number,
  g: number,
  b: number,
  scale = 1,
): void {
  const s = Math.max(1, Math.round(scale));
  let cursorX = startX;
  for (let i = 0; i < text.length; i++) {
    const glyph = DIGIT_GLYPHS[text[i]!];
    if (!glyph) {
      cursorX += 4 * s;
      continue;
    }
    for (let row = 0; row < 5; row++) {
      const bits = glyph[row]!;
      for (let col = 0; col < 3; col++) {
        if ((bits & (1 << (2 - col))) !== 0) {
          for (let dy = 0; dy < s; dy++) {
            for (let dx = 0; dx < s; dx++) {
              blendPixel(img, cursorX + col * s + dx, startY + row * s + dy, r, g, b, 1);
            }
          }
        }
      }
    }
    cursorX += 4 * s;
  }
}

/**
 * Draw a crisp pixel coordinate ruler along the top and left borders of a PNG screenshot
 * (with 50px minor ticks, 100px labeled major ticks, and subtle 100px crosshair markers).
 *
 * Fail-safe: returns the original `pngBase64` unchanged if decoding fails or image is tiny.
 */
export function drawCoordinateRuler(pngBase64: string): string {
  try {
    const decoded = decodePng(pngBase64);
    if (!decoded || decoded.width < 40 || decoded.height < 40) {
      return pngBase64;
    }

    const topStripH = 14;
    const leftStripW = 24;
    const img: DecodedPixels = {
      width: decoded.width,
      height: decoded.height,
      channels: decoded.channels,
      data: new Uint8Array(decoded.data),
    };

    // Dark translucent ruler strips along top and left edges.
    for (let y = 0; y < Math.min(topStripH, img.height); y++) {
      for (let x = 0; x < img.width; x++) {
        blendPixel(img, x, y, 16, 18, 24, 0.72);
      }
    }
    for (let y = topStripH; y < img.height; y++) {
      for (let x = 0; x < Math.min(leftStripW, img.width); x++) {
        blendPixel(img, x, y, 16, 18, 24, 0.72);
      }
    }

    // Crisp amber/cyan separator borders along the inner ruler edge.
    for (let x = leftStripW; x < img.width; x++) {
      blendPixel(img, x, topStripH, 96, 165, 250, 0.85);
    }
    for (let y = topStripH; y < img.height; y++) {
      blendPixel(img, leftStripW, y, 96, 165, 250, 0.85);
    }

    // Top X-axis ticks (50px minor, 100px major + numeric label).
    for (let x = 50; x < img.width; x += 50) {
      const major = x % 100 === 0;
      const tickH = major ? 10 : 5;
      for (let dy = 0; dy < tickH; dy++) {
        blendPixel(
          img,
          x,
          topStripH - 1 - dy,
          major ? 250 : 180,
          major ? 204 : 196,
          major ? 21 : 220,
          0.95,
        );
      }
      if (major && x + 16 < img.width) {
        drawDigits(img, String(x), x + 2, 2, 248, 250, 252);
      }
    }

    // Left Y-axis ticks (50px minor, 100px major + numeric label).
    for (let y = 50; y < img.height; y += 50) {
      const major = y % 100 === 0;
      const tickW = major ? 8 : 4;
      for (let dx = 0; dx < tickW; dx++) {
        blendPixel(
          img,
          leftStripW - 1 - dx,
          y,
          major ? 250 : 180,
          major ? 204 : 196,
          major ? 21 : 220,
          0.95,
        );
      }
      if (major && y + 7 < img.height) {
        drawDigits(img, String(y), 2, y + 2, 248, 250, 252);
      }
    }

    // Subtle 100px grid crosshairs in the interior for easier visual grounding.
    for (let y = 100; y < img.height; y += 100) {
      for (let x = 100; x < img.width; x += 100) {
        for (let d = -2; d <= 2; d++) {
          blendPixel(img, x + d, y, 96, 165, 250, 0.35);
          blendPixel(img, x, y + d, 96, 165, 250, 0.35);
        }
      }
    }

    return encodePng(img).toString("base64");
  } catch {
    return pngBase64;
  }
}
