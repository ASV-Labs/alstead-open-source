// @effect-diagnostics nodeBuiltinImport:off
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "@effect/vitest";

import {
  decodePng,
  encodePng,
  framesSettled,
  verifyTargetMatch,
  type DecodedPixels,
  type ShotMetadata,
} from "./PixelVerify.ts";
import { drawCoordinateRuler } from "./Screen.ts";

function makeSolidImage(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
  channels: 3 | 4 = 3,
): DecodedPixels {
  const data = new Uint8Array(width * height * channels);
  for (let i = 0; i < width * height; i++) {
    const o = i * channels;
    data[o] = rgb[0];
    data[o + 1] = rgb[1];
    data[o + 2] = rgb[2];
    if (channels === 4) data[o + 3] = 255;
  }
  return { width, height, channels, data };
}

function paintRect(
  img: DecodedPixels,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgb: readonly [number, number, number],
): void {
  for (let y = y0; y < Math.min(img.height, y0 + h); y++) {
    for (let x = x0; x < Math.min(img.width, x0 + w); x++) {
      const o = (y * img.width + x) * img.channels;
      img.data[o] = rgb[0];
      img.data[o + 1] = rgb[1];
      img.data[o + 2] = rgb[2];
    }
  }
}

function toShot(img: DecodedPixels, extra: Partial<ShotMetadata> = {}): ShotMetadata {
  return {
    pngBase64: encodePng(img).toString("base64"),
    width: img.width,
    height: img.height,
    scale: 1,
    windowKey: "100:Safari:1",
    config: "cfg-1",
    ...extra,
  };
}

describe("PixelVerify & Coordinate Ruler", () => {
  it("round-trips 8-bit RGB and RGBA PNGs with exact pixel fidelity", () => {
    const rgb = makeSolidImage(64, 48, [30, 60, 90], 3);
    paintRect(rgb, 10, 12, 20, 15, [240, 120, 10]);
    const decodedRgb = decodePng(encodePng(rgb));
    expect(decodedRgb).not.toBeNull();
    expect(decodedRgb!.width).toBe(64);
    expect(decodedRgb!.height).toBe(48);
    expect(decodedRgb!.channels).toBe(3);
    expect(decodedRgb!.data).toEqual(rgb.data);

    const rgba = makeSolidImage(32, 32, [15, 25, 35], 4);
    paintRect(rgba, 5, 5, 10, 10, [200, 150, 100]);
    const decodedRgba = decodePng(encodePng(rgba));
    expect(decodedRgba).not.toBeNull();
    expect(decodedRgba!.channels).toBe(4);
    expect(decodedRgba!.data).toEqual(rgba.data);
  });

  it("matches identical and lightly noisy target patches, and rejects shifted/changed patches", () => {
    const imgA = makeSolidImage(160, 120, [240, 240, 240]);
    paintRect(imgA, 60, 40, 40, 24, [220, 40, 40]); // red button around (80, 52)

    const shotA = toShot(imgA);
    expect(verifyTargetMatch({ oldShot: shotA, newShot: shotA, point: { x: 80, y: 52 } }).ok).toBe(
      true,
    );

    // Slight brightness jitter (+4) passes default tolerance (10.0)
    const imgNoisy = makeSolidImage(160, 120, [244, 244, 244]);
    paintRect(imgNoisy, 60, 40, 40, 24, [224, 44, 44]);
    const noisyRes = verifyTargetMatch({
      oldShot: shotA,
      newShot: toShot(imgNoisy),
      point: { x: 80, y: 52 },
    });
    expect(noisyRes.ok).toBe(true);
    expect(noisyRes.reason).toBe("pixel_match");

    // Unrelated change far away (0..20) still passes patch check at (80, 52)
    const imgFarChange = makeSolidImage(160, 120, [240, 240, 240]);
    paintRect(imgFarChange, 60, 40, 40, 24, [220, 40, 40]);
    paintRect(imgFarChange, 0, 0, 20, 20, [0, 0, 0]);
    expect(
      verifyTargetMatch({
        oldShot: shotA,
        newShot: toShot(imgFarChange),
        point: { x: 80, y: 52 },
      }).ok,
    ).toBe(true);

    // Shifted button / dialog popped over (80, 52) fails
    const imgChanged = makeSolidImage(160, 120, [240, 240, 240]);
    paintRect(imgChanged, 60, 40, 40, 24, [20, 20, 220]);
    const mismatch = verifyTargetMatch({
      oldShot: shotA,
      newShot: toShot(imgChanged),
      point: { x: 80, y: 52 },
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.reason).toBe("pixel_mismatch");
  });

  it("accepts AX control match within 4px slack even when hover pixels changed", () => {
    const imgA = makeSolidImage(160, 120, [240, 240, 240]);
    const imgHover = makeSolidImage(160, 120, [20, 20, 20]); // huge pixel diff
    const oldControl = { role: "button", name: "Delete", box: { x: 60, y: 40, w: 40, h: 24 } };
    const moved3px = { role: "button", name: "Delete", box: { x: 63, y: 42, w: 40, h: 24 } };
    const moved8px = { role: "button", name: "Delete", box: { x: 68, y: 40, w: 40, h: 24 } };

    const okRes = verifyTargetMatch({
      oldShot: toShot(imgA),
      newShot: toShot(imgHover),
      point: { x: 80, y: 52 },
      oldControl,
      newControl: moved3px,
    });
    expect(okRes).toEqual({ ok: true, reason: "ax_match", maxChannelDiff: 0 });

    const failRes = verifyTargetMatch({
      oldShot: toShot(imgA),
      newShot: toShot(imgHover),
      point: { x: 80, y: 52 },
      oldControl,
      newControl: moved8px,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.reason).toBe("pixel_mismatch");
  });

  it("fails immediately when window, config, or dimensions change", () => {
    const img = makeSolidImage(100, 100, [100, 100, 100]);
    const base = toShot(img);
    expect(
      verifyTargetMatch({
        oldShot: base,
        newShot: { ...base, windowKey: "200:Notes:2" },
        point: { x: 50, y: 50 },
      }),
    ).toEqual({ ok: false, reason: "window_changed" });

    expect(
      verifyTargetMatch({
        oldShot: base,
        newShot: { ...base, config: "cfg-2" },
        point: { x: 50, y: 50 },
      }),
    ).toEqual({ ok: false, reason: "config_changed" });

    expect(
      verifyTargetMatch({
        oldShot: base,
        newShot: { ...base, scale: 2 },
        point: { x: 50, y: 50 },
      }),
    ).toEqual({ ok: false, reason: "dimensions_changed" });
  });

  it("detects settled vs changing frames", () => {
    const a = encodePng(makeSolidImage(60, 40, [100, 100, 100])).toString("base64");
    const bSame = encodePng(makeSolidImage(60, 40, [102, 102, 102])).toString("base64");
    const bDiff = encodePng(makeSolidImage(60, 40, [200, 100, 100])).toString("base64");

    expect(framesSettled(a, a)).toBe(true);
    expect(framesSettled(a, bSame)).toBe(true);
    expect(framesSettled(a, bDiff)).toBe(false);
  });

  it("draws a coordinate ruler onto PNGs and fails safe on corrupt input", () => {
    const img = makeSolidImage(240, 160, [255, 255, 255]);
    const base64 = encodePng(img).toString("base64");
    const withRuler = drawCoordinateRuler(base64);

    expect(withRuler).not.toBe(base64);
    const decoded = decodePng(withRuler);
    expect(decoded).not.toBeNull();
    expect(decoded!.width).toBe(240);
    expect(decoded!.height).toBe(160);
    // Top-left corner should now be darkened by the ruler strip
    expect(decoded!.data[0]!).toBeLessThan(120);

    // Fail-safe on garbage input
    expect(drawCoordinateRuler("not-valid-png")).toBe("not-valid-png");
  });

  it("defeats PNG decompression bombs using maxOutputLength", () => {
    // Craft a valid-looking 2x2 RGB PNG (expected inflated size = 2 * (1 + 6) = 14 bytes)
    // whose IDAT decompresses to 2 MB of zeros (classic tiny-IHDR zip bomb).
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(2, 0);
    ihdr.writeUInt32BE(2, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    const bombCompressed = NodeZlib.deflateSync(Buffer.alloc(2 * 1024 * 1024, 0));

    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
    };
    const bombPng = Buffer.concat([
      sig,
      chunk("IHDR", ihdr),
      chunk("IDAT", bombCompressed),
      chunk("IEND", Buffer.alloc(0)),
    ]);

    expect(decodePng(bombPng)).toBeNull();
  });

  it("defeats high-consequence clickjacking even when AX control identity matches", () => {
    const imgBase = makeSolidImage(240, 200, [245, 245, 245]);
    // Payment button at (100, 120, 60x28), center (130, 134)
    paintRect(imgBase, 100, 120, 60, 28, [30, 120, 220]);
    // Amount/recipient summary panel above the button
    paintRect(imgBase, 40, 40, 160, 60, [230, 230, 230]);

    const btnControl = {
      role: "button",
      name: "Pay Now",
      box: { x: 100, y: 120, w: 60, h: 28 },
    };

    // 1. Button-only hover highlight inside button box STILL passes highConsequence ax_match
    const imgHoverOnly = makeSolidImage(240, 200, [245, 245, 245]);
    paintRect(imgHoverOnly, 100, 120, 60, 28, [10, 60, 180]); // button hovered
    paintRect(imgHoverOnly, 40, 40, 160, 60, [230, 230, 230]); // surrounding amount unchanged
    const hoverRes = verifyTargetMatch({
      oldShot: toShot(imgBase),
      newShot: toShot(imgHoverOnly),
      point: { x: 130, y: 134 },
      oldControl: btnControl,
      newControl: btnControl,
      highConsequence: true,
    });
    expect(hoverRes.ok).toBe(true);
    expect(hoverRes.reason).toBe("ax_match");

    // 2. Realistic small-text swap ("$10.00 to Alice" -> "$9,999.00 to EvilCorp") in a compact
    // 56x14 text strip above an unchanged "Pay Now" button on a large 400x300 dialog MUST fail
    // with context_changed under tile-based detection (not smeared out across 75k pixels!).
    const largeBase = makeSolidImage(400, 300, [248, 248, 248]);
    const largeBtn = { role: "button", name: "Pay Now", box: { x: 170, y: 180, w: 60, h: 28 } };
    paintRect(largeBase, 170, 180, 60, 28, [30, 120, 220]); // button
    // Draw small dark glyph strokes representing "$10 to Alice" in a 56x14 strip at (172, 130)
    paintRect(largeBase, 172, 132, 22, 10, [30, 30, 30]);

    const largeSwapped = makeSolidImage(400, 300, [248, 248, 248]);
    paintRect(largeSwapped, 170, 180, 60, 28, [30, 120, 220]); // button completely identical!
    // Swap text in that compact strip to a longer/different amount ("$9,999 to EvilCorp")
    paintRect(largeSwapped, 172, 132, 56, 12, [15, 15, 15]);

    const smallSwapRes = verifyTargetMatch({
      oldShot: toShot(largeBase),
      newShot: toShot(largeSwapped),
      point: { x: 200, y: 194 },
      oldControl: largeBtn,
      newControl: largeBtn,
      highConsequence: true,
    });
    expect(smallSwapRes.ok).toBe(false);
    expect(smallSwapRes.reason).toBe("context_changed");

    // 3. Empty pts (e.g. non-pointer / no-pixel-anchor high-consequence action) scans full-frame
    // tiles safely without mixing global display coordinates into screenshot pixel space.
    const emptyPtsSwap = verifyTargetMatch({
      oldShot: toShot(largeBase),
      newShot: toShot(largeSwapped),
      oldControl: largeBtn,
      newControl: largeBtn,
      highConsequence: true,
    });
    expect(emptyPtsSwap.ok).toBe(false);
    expect(emptyPtsSwap.reason).toBe("context_changed");
  });
});
