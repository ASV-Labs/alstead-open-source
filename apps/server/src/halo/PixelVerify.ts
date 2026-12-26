// @effect-diagnostics nodeBuiltinImport:off
/**
 * Pure-Node PNG codec and pixel stale-frame verification for HALO
 *
 * Ports `desktop-control/core/engine.py:region_matches` using only `node:zlib`
 * (zero native/npm image dependencies). Supports 8-bit RGB, RGBA, Grayscale,
 * and Grayscale+Alpha PNGs with all 5 standard scanline filters (None, Sub, Up,
 * Average, Paeth) — matching `FastPNG.swift` (8-bit RGB + Up filter).
 *
 * @module halo/PixelVerify
 */
import * as NodeZlib from "node:zlib";

import type { HaloPoint, HaloRect } from "@alstead/contracts";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface DecodedPixels {
  readonly width: number;
  readonly height: number;
  /** Number of channels per pixel: 3 (RGB) or 4 (RGBA). */
  readonly channels: 3 | 4;
  /** Packed row-major pixel data (`width * height * channels` bytes). */
  readonly data: Uint8Array;
}

export interface ShotMetadata {
  readonly pngBase64: string;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly windowKey?: string | null | undefined;
  readonly config?: string | null | undefined;
}

export interface ControlSnapshot {
  readonly role: string;
  readonly name: string;
  readonly box: HaloRect;
}

export interface TargetMatchInput {
  readonly oldShot: ShotMetadata;
  readonly newShot: ShotMetadata;
  readonly point?: HaloPoint | undefined;
  readonly points?: ReadonlyArray<HaloPoint> | undefined;
  readonly oldControl?: ControlSnapshot | null | undefined;
  readonly newControl?: ControlSnapshot | null | undefined;
  /** Patch half-width around each target point in image pixels (default 24). */
  readonly radius?: number | undefined;
  /** Max allowed per-channel mean absolute RGB difference (0–255, default 10.0). */
  readonly tolerance?: number | undefined;
  /** Max allowed AX control box movement in pixels/points to accept without pixel match (default 4). */
  readonly axSlackPx?: number | undefined;
  /**
   * When true (high-consequence actions: send, pay, delete, credentials, permission),
   * even an AX identity match verifies that surrounding-region pixels around the target
   * have not shifted drastically (clickjacking / amount-swap defense).
   */
  readonly highConsequence?: boolean | undefined;
  /** Half-width of the surrounding context region in image pixels for high-consequence checks (default 140). */
  readonly contextRadius?: number | undefined;
  /** Max allowed per-channel mean diff in the surrounding context region (default 18.0). */
  readonly contextTolerance?: number | undefined;
}

export type TargetMatchReason =
  | "identical"
  | "ax_match"
  | "pixel_match"
  | "window_changed"
  | "dimensions_changed"
  | "config_changed"
  | "decode_failed"
  | "out_of_bounds"
  | "pixel_mismatch"
  | "context_changed";

export interface TargetMatchResult {
  readonly ok: boolean;
  readonly reason: TargetMatchReason;
  readonly maxChannelDiff?: number | undefined;
}

// Precomputed IEEE 802.3 CRC-32 table for PNG chunk encoding.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffers: ReadonlyArray<Uint8Array>): number {
  let c = 0xffffffff;
  for (const buf of buffers) {
    for (let i = 0; i < buf.length; i++) {
      c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function toBuffer(input: Buffer | Uint8Array | string): Buffer {
  if (typeof input === "string") return Buffer.from(input, "base64");
  return Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

/**
 * Decode an 8-bit PNG (RGB, RGBA, Grayscale, or Grayscale+Alpha; non-interlaced)
 * into packed RGB or RGBA pixel bytes. Returns `null` on malformed or unsupported PNGs.
 */
export function decodePng(input: Buffer | Uint8Array | string): DecodedPixels | null {
  try {
    const buf = toBuffer(input);
    if (buf.length < 33) return null;
    if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;

    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = -1;
    let interlace = 0;
    let seenIhdr = false;
    const idatChunks: Buffer[] = [];

    let offset = 8;
    while (offset + 12 <= buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd + 4 > buf.length) return null;

      if (type === "IHDR") {
        if (length !== 13) return null;
        width = buf.readUInt32BE(dataStart);
        height = buf.readUInt32BE(dataStart + 4);
        bitDepth = buf[dataStart + 8]!;
        colorType = buf[dataStart + 9]!;
        const compression = buf[dataStart + 10]!;
        const filterMethod = buf[dataStart + 11]!;
        interlace = buf[dataStart + 12]!;
        if (
          width <= 0 ||
          height <= 0 ||
          bitDepth !== 8 ||
          compression !== 0 ||
          filterMethod !== 0 ||
          interlace !== 0
        ) {
          return null;
        }
        seenIhdr = true;
      } else if (type === "IDAT") {
        idatChunks.push(buf.subarray(dataStart, dataEnd));
      } else if (type === "IEND") {
        break;
      }

      offset = dataEnd + 4;
    }

    if (!seenIhdr || idatChunks.length === 0) return null;

    let srcChannels: number;
    if (colorType === 2) srcChannels = 3;
    else if (colorType === 6) srcChannels = 4;
    else if (colorType === 0) srcChannels = 1;
    else if (colorType === 4) srcChannels = 2;
    else return null;

    // Guard against absurd decompression bombs (> 64M pixels).
    if (width * height > 64_000_000) return null;

    const stride = width * srcChannels;
    const expectedLen = height * (1 + stride);
    // Cap decompressed output strictly to expectedLen (+ small slack) to defeat PNG zip bombs.
    const maxOutputLength = Math.min(expectedLen + 1024, 256 * 1024 * 1024);
    const raw = NodeZlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength });
    if (raw.length < expectedLen) return null;

    const recon = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
      const filterType = raw[y * (1 + stride)]!;
      const srcRowStart = y * (1 + stride) + 1;
      const dstRowStart = y * stride;
      const prevRowStart = (y - 1) * stride;

      for (let x = 0; x < stride; x++) {
        const rawByte = raw[srcRowStart + x]!;
        const a = x >= srcChannels ? recon[dstRowStart + x - srcChannels]! : 0;
        const b = y > 0 ? recon[prevRowStart + x]! : 0;
        const c = y > 0 && x >= srcChannels ? recon[prevRowStart + x - srcChannels]! : 0;

        let value: number;
        switch (filterType) {
          case 0:
            value = rawByte;
            break;
          case 1:
            value = (rawByte + a) & 0xff;
            break;
          case 2:
            value = (rawByte + b) & 0xff;
            break;
          case 3:
            value = (rawByte + ((a + b) >> 1)) & 0xff;
            break;
          case 4:
            value = (rawByte + paethPredictor(a, b, c)) & 0xff;
            break;
          default:
            return null;
        }
        recon[dstRowStart + x] = value;
      }
    }

    if (srcChannels === 3 || srcChannels === 4) {
      return { width, height, channels: srcChannels, data: recon };
    }

    // Expand grayscale / grayscale+alpha into RGB / RGBA for uniform processing.
    const outChannels: 3 | 4 = srcChannels === 2 ? 4 : 3;
    const expanded = new Uint8Array(width * height * outChannels);
    for (let i = 0; i < width * height; i++) {
      const gray = recon[i * srcChannels]!;
      const dst = i * outChannels;
      expanded[dst] = gray;
      expanded[dst + 1] = gray;
      expanded[dst + 2] = gray;
      if (outChannels === 4) {
        expanded[dst + 3] = recon[i * srcChannels + 1]!;
      }
    }
    return { width, height, channels: outChannels, data: expanded };
  } catch {
    return null;
  }
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32([typeBuf, data]), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Encode packed 8-bit RGB or RGBA pixels into a valid PNG buffer (using Up row filter).
 */
export function encodePng(pixels: DecodedPixels): Buffer {
  const { width, height, channels, data } = pixels;
  const stride = width * channels;
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA or RGB
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // no interlace

  const filtered = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const outRow = y * (1 + stride);
    const inRow = y * stride;
    filtered[outRow] = 2; // PNG filter "Up"
    if (y === 0) {
      for (let x = 0; x < stride; x++) {
        filtered[outRow + 1 + x] = data[inRow + x]!;
      }
    } else {
      const prevRow = (y - 1) * stride;
      for (let x = 0; x < stride; x++) {
        filtered[outRow + 1 + x] = (data[inRow + x]! - data[prevRow + x]!) & 0xff;
      }
    }
  }

  const compressed = NodeZlib.deflateSync(filtered, { level: 1 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Mean absolute RGB difference per channel over `[left, right) × [top, bottom)`.
 */
export function meanChannelDifference(
  a: DecodedPixels,
  b: DecodedPixels,
  left: number,
  top: number,
  right: number,
  bottom: number,
): readonly [number, number, number] {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  const count = (right - left) * (bottom - top);
  if (count <= 0) return [255, 255, 255];

  const aCh = a.channels;
  const bCh = b.channels;
  const aStride = a.width * aCh;
  const bStride = b.width * bCh;

  for (let y = top; y < bottom; y++) {
    let aIdx = y * aStride + left * aCh;
    let bIdx = y * bStride + left * bCh;
    for (let x = left; x < right; x++) {
      sumR += Math.abs(a.data[aIdx]! - b.data[bIdx]!);
      sumG += Math.abs(a.data[aIdx + 1]! - b.data[bIdx + 1]!);
      sumB += Math.abs(a.data[aIdx + 2]! - b.data[bIdx + 2]!);
      aIdx += aCh;
      bIdx += bCh;
    }
  }
  return [sumR / count, sumG / count, sumB / count];
}

/**
 * Localized tile-based RGB difference across `[left, right) × [top, bottom)`, excluding
 * an inner rectangle (the hovered button itself). Splitting the surrounding region into
 * 16×16 tiles defeats clickjacking attacks where a small text field (e.g. "$10" → "$9,999"
 * or recipient name) changes while 98% of the background stays identical.
 */
function analyzeSurroundingTiles(
  a: DecodedPixels,
  b: DecodedPixels,
  left: number,
  top: number,
  right: number,
  bottom: number,
  exLeft: number,
  exTop: number,
  exRight: number,
  exBottom: number,
  tileMeanThreshold: number,
  tileSize = 16,
): {
  readonly worstTileMeanDiff: number;
  readonly changedTiles: number;
  readonly maxChangedPixelRatio: number;
} {
  const aCh = a.channels;
  const bCh = b.channels;
  const aStride = a.width * aCh;
  const bStride = b.width * bCh;

  let worstTileMeanDiff = 0;
  let changedTiles = 0;
  let maxChangedPixelRatio = 0;
  let totalChecked = 0;

  for (let ty = top; ty < bottom; ty += tileSize) {
    const tyEnd = Math.min(bottom, ty + tileSize);
    for (let tx = left; tx < right; tx += tileSize) {
      const txEnd = Math.min(right, tx + tileSize);
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let count = 0;
      let stronglyChanged = 0;

      for (let y = ty; y < tyEnd; y++) {
        const inExY = y >= exTop && y < exBottom;
        let aIdx = y * aStride + tx * aCh;
        let bIdx = y * bStride + tx * bCh;
        for (let x = tx; x < txEnd; x++) {
          if (!(inExY && x >= exLeft && x < exRight)) {
            const dr = Math.abs(a.data[aIdx]! - b.data[bIdx]!);
            const dg = Math.abs(a.data[aIdx + 1]! - b.data[bIdx + 1]!);
            const db = Math.abs(a.data[aIdx + 2]! - b.data[bIdx + 2]!);
            sumR += dr;
            sumG += dg;
            sumB += db;
            if (dr > 32 || dg > 32 || db > 32) stronglyChanged += 1;
            count += 1;
          }
          aIdx += aCh;
          bIdx += bCh;
        }
      }

      if (count < 24) continue;
      totalChecked += count;
      const tileMaxMean = Math.max(sumR / count, sumG / count, sumB / count);
      const changedRatio = stronglyChanged / count;
      if (tileMaxMean > worstTileMeanDiff) worstTileMeanDiff = tileMaxMean;
      if (changedRatio > maxChangedPixelRatio) maxChangedPixelRatio = changedRatio;
      if (tileMaxMean > tileMeanThreshold || changedRatio > 0.12) {
        changedTiles += 1;
      }
    }
  }

  if (totalChecked === 0) {
    const full = meanChannelDifference(a, b, left, top, right, bottom);
    const fullMax = Math.max(full[0], full[1], full[2]);
    return {
      worstTileMeanDiff: fullMax,
      changedTiles: fullMax > tileMeanThreshold ? 2 : 0,
      maxChangedPixelRatio: 0,
    };
  }
  return { worstTileMeanDiff, changedTiles, maxChangedPixelRatio };
}

function sameControl(
  oldControl: ControlSnapshot | null | undefined,
  newControl: ControlSnapshot | null | undefined,
  axSlackPx: number,
): boolean {
  if (!oldControl || !newControl) return false;
  const oldName = oldControl.name.trim();
  const newName = newControl.name.trim();
  if (!oldName || oldName !== newName) return false;
  if (oldControl.role.trim().toLowerCase() !== newControl.role.trim().toLowerCase()) return false;
  const dx = Math.abs(oldControl.box.x - newControl.box.x);
  const dy = Math.abs(oldControl.box.y - newControl.box.y);
  const dw = Math.abs(oldControl.box.w - newControl.box.w);
  const dh = Math.abs(oldControl.box.h - newControl.box.h);
  return Math.max(dx, dy, dw, dh) <= axSlackPx;
}

/**
 * Verify that `newShot` still shows what `oldShot` showed around the target point(s)
 * before executing an approved or delayed pointer action.
 *
 * Rules (matching `desktop-control/core/engine.py`):
 * 1. Fails if windowKey, config hash (when both present), dimensions, or scale changed.
 * 2. Succeeds if AX control has identical role + non-empty name and moved <= `axSlackPx` (4px).
 * 3. Otherwise succeeds if `radius` (24px) patch around each point has max per-channel
 *    mean absolute RGB difference <= `tolerance` (10.0).
 */
export function verifyTargetMatch(input: TargetMatchInput): TargetMatchResult {
  const {
    oldShot,
    newShot,
    oldControl,
    newControl,
    radius = 24,
    tolerance = 10.0,
    axSlackPx = 4,
  } = input;

  if ((oldShot.windowKey ?? null) !== (newShot.windowKey ?? null)) {
    return { ok: false, reason: "window_changed" };
  }
  if (oldShot.config && newShot.config && oldShot.config !== newShot.config) {
    return { ok: false, reason: "config_changed" };
  }
  if (
    oldShot.width !== newShot.width ||
    oldShot.height !== newShot.height ||
    oldShot.scale !== newShot.scale
  ) {
    return { ok: false, reason: "dimensions_changed" };
  }

  const pts: HaloPoint[] = [];
  if (input.points && input.points.length > 0) {
    pts.push(...input.points);
  } else if (input.point) {
    pts.push(input.point);
  }

  // AX identity match (only for single-point clicks; drags are verified by pixels alone).
  if (pts.length <= 1 && sameControl(oldControl, newControl, axSlackPx)) {
    if (!input.highConsequence || oldShot.pngBase64 === newShot.pngBase64) {
      return { ok: true, reason: "ax_match", maxChannelDiff: 0 };
    }
    // For high-consequence actions (send/pay/delete/credentials/permission), verify localized
    // 16×16 tiles in the surrounding context region have not shifted (defeats amount/recipient clickjacking).
    const a = decodePng(oldShot.pngBase64);
    const b = decodePng(newShot.pngBase64);
    if (!a || !b || a.width !== b.width || a.height !== b.height) {
      return { ok: false, reason: "decode_failed" };
    }
    const contextRadius = input.contextRadius ?? 360;
    const contextTolerance = input.contextTolerance ?? 16.0;
    const tileMeanThreshold = Math.min(12.0, contextTolerance);

    let left: number;
    let top: number;
    let right: number;
    let bottom: number;
    let exLeft: number;
    let exTop: number;
    let exRight: number;
    let exBottom: number;

    if (pts.length === 1) {
      const anchor = pts[0]!;
      const cx = Math.round(anchor.x);
      const cy = Math.round(anchor.y);
      left = Math.max(0, cx - contextRadius);
      top = Math.max(0, cy - contextRadius);
      right = Math.min(a.width, cx + contextRadius + 1);
      bottom = Math.min(a.height, cy + contextRadius + 1);
      if (left >= right || top >= bottom) {
        return { ok: false, reason: "out_of_bounds" };
      }
      const halfBtnW = Math.max(radius, Math.ceil((oldControl!.box.w * oldShot.scale) / 2) + 4);
      const halfBtnH = Math.max(radius, Math.ceil((oldControl!.box.h * oldShot.scale) / 2) + 4);
      exLeft = cx - halfBtnW;
      exTop = cy - halfBtnH;
      exRight = cx + halfBtnW + 1;
      exBottom = cy + halfBtnH + 1;
    } else {
      // No pixel-space anchor provided: inspect the full frame in localized tiles (never mix global coords into pixel space).
      left = 0;
      top = 0;
      right = a.width;
      bottom = a.height;
      exLeft = 0;
      exTop = 0;
      exRight = 0;
      exBottom = 0;
    }

    const analysis = analyzeSurroundingTiles(
      a,
      b,
      left,
      top,
      right,
      bottom,
      exLeft,
      exTop,
      exRight,
      exBottom,
      tileMeanThreshold,
    );
    if (
      analysis.worstTileMeanDiff > contextTolerance ||
      analysis.changedTiles >= 2 ||
      analysis.maxChangedPixelRatio > 0.18
    ) {
      return { ok: false, reason: "context_changed", maxChannelDiff: analysis.worstTileMeanDiff };
    }
    return { ok: true, reason: "ax_match", maxChannelDiff: analysis.worstTileMeanDiff };
  }

  if (pts.length === 0 || oldShot.pngBase64 === newShot.pngBase64) {
    return { ok: true, reason: "identical", maxChannelDiff: 0 };
  }

  const a = decodePng(oldShot.pngBase64);
  const b = decodePng(newShot.pngBase64);
  if (!a || !b || a.width !== b.width || a.height !== b.height) {
    return { ok: false, reason: "decode_failed" };
  }

  let worstDiff = 0;
  for (const pt of pts) {
    const cx = Math.round(pt.x);
    const cy = Math.round(pt.y);
    const left = Math.max(0, cx - radius);
    const top = Math.max(0, cy - radius);
    const right = Math.min(a.width, cx + radius + 1);
    const bottom = Math.min(a.height, cy + radius + 1);
    if (left >= right || top >= bottom) {
      return { ok: false, reason: "out_of_bounds" };
    }
    const diffs = meanChannelDifference(a, b, left, top, right, bottom);
    const maxDiff = Math.max(diffs[0], diffs[1], diffs[2]);
    if (maxDiff > worstDiff) worstDiff = maxDiff;
    if (maxDiff > tolerance) {
      return { ok: false, reason: "pixel_mismatch", maxChannelDiff: maxDiff };
    }
  }

  return { ok: true, reason: "pixel_match", maxChannelDiff: worstDiff };
}

/**
 * Returns `true` when two consecutive PNG screenshots have settled (mean absolute RGB
 * difference across the frame is <= `tolerance`).
 */
export function framesSettled(
  pngA: Buffer | Uint8Array | string,
  pngB: Buffer | Uint8Array | string,
  tolerance = 4.0,
): boolean {
  if (typeof pngA === "string" && typeof pngB === "string" && pngA === pngB) {
    return true;
  }
  const a = decodePng(pngA);
  const b = decodePng(pngB);
  if (!a || !b || a.width !== b.width || a.height !== b.height) {
    return false;
  }
  const diffs = meanChannelDifference(a, b, 0, 0, a.width, a.height);
  return Math.max(diffs[0], diffs[1], diffs[2]) <= tolerance;
}
