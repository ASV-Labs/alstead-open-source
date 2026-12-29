import { describe, expect, it } from "@effect/vitest";

import type { AxNodeInfo } from "./NativeHandsProcess.ts";
import { decodePng, encodePng, type DecodedPixels } from "./PixelVerify.ts";
import {
  COMPACT_SHOT_BUDGET,
  DEFAULT_SHOT_BUDGET,
  QUICK_SHOT_BUDGET,
  fitScale,
  type ScreenMapping,
} from "./Screen.ts";
import {
  BROWSER_DOM_SOM_QUERY_JS,
  drawSetOfMarkOverlay,
  filterInteractiveAxNodes,
  formatCompactAxLegend,
  mergeBrowserDomIntoSetOfMark,
  type BrowserDomSomElement,
  type BrowserDomSomSnapshot,
  type DrawSetOfMarkOverlayOptions,
  type FilterInteractiveAxOptions,
  type FilterInteractiveAxResult,
  type FilterInteractiveAxStats,
  type FormatCompactAxLegendOptions,
  type MergeBrowserDomOptions,
  type SetOfMarkEntry,
} from "./SetOfMark.ts";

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

function pixelAt(img: DecodedPixels, x: number, y: number): readonly [number, number, number] {
  const o = (y * img.width + x) * img.channels;
  return [img.data[o]!, img.data[o + 1]!, img.data[o + 2]!];
}

function countModifiedPixels(
  img: DecodedPixels,
  bg: readonly [number, number, number],
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let count = 0;
  for (let y = Math.max(0, y0); y <= Math.min(img.height - 1, y1); y++) {
    for (let x = Math.max(0, x0); x <= Math.min(img.width - 1, x1); x++) {
      const [r, g, b] = pixelAt(img, x, y);
      if (r !== bg[0] || g !== bg[1] || b !== bg[2]) {
        count += 1;
      }
    }
  }
  return count;
}

describe("SetOfMark", () => {
  describe("filterInteractiveAxNodes", () => {
    it("drops non-interactive layout containers unless pressable or small+meaningfully labeled", () => {
      const nodes: AxNodeInfo[] = [
        { i: 1, depth: 1, role: "AXGroup", x: 0, y: 0, w: 1200, h: 800 },
        { i: 2, depth: 2, role: "AXScrollArea", title: "Messages", x: 0, y: 40, w: 900, h: 700 },
        { i: 3, depth: 2, role: "AXSplitGroup", x: 0, y: 0, w: 1200, h: 800 },
        { i: 4, depth: 2, role: "AXLayoutArea", x: 10, y: 10, w: 600, h: 400 },
        { i: 5, depth: 2, role: "AXUnknown", x: 20, y: 20, w: 100, h: 40 },
        { i: 6, depth: 2, role: "AXWebArea", title: "Inbox - Mail", x: 0, y: 0, w: 1440, h: 900 },
        { i: 7, depth: 2, role: "AXSheet", title: "Confirm", x: 200, y: 200, w: 500, h: 300 },
        { i: 8, depth: 2, role: "AXDrawer", x: 900, y: 50, w: 300, h: 600 },
        // Punctuation/whitespace-only label on small container -> still dropped
        { i: 9, depth: 3, role: "AXGroup", title: "   ---  ", x: 50, y: 50, w: 40, h: 24 },
        // Tiny 2x2 container even with label -> dropped
        { i: 10, depth: 3, role: "AXGroup", title: "Dot", x: 80, y: 50, w: 2, h: 2 },
        // Rescued container: pressable=true
        {
          i: 11,
          depth: 3,
          role: "AXGroup",
          description: "Quick Action",
          x: 100,
          y: 100,
          w: 90,
          h: 32,
          pressable: true,
        },
        // Rescued container: meaningful label + small clickable bounds
        {
          i: 12,
          depth: 3,
          role: "AXGroup",
          title: "Archive",
          x: 220,
          y: 100,
          w: 84,
          h: 28,
        },
        // Non-pressable static text -> dropped
        {
          i: 13,
          depth: 3,
          role: "AXStaticText",
          value: "Last updated 2m ago",
          x: 340,
          y: 100,
          w: 140,
          h: 18,
        },
        // Pressable static text -> kept
        {
          i: 14,
          depth: 3,
          role: "AXStaticText",
          title: "Forgot password?",
          x: 500,
          y: 100,
          w: 120,
          h: 18,
          pressable: true,
        },
        // Standard interactive controls -> kept
        {
          i: 15,
          depth: 3,
          role: "AXButton",
          title: "Reply",
          x: 100,
          y: 200,
          w: 80,
          h: 32,
          pressable: true,
        },
        // AXGroup with AXTabButton subrole -> normalized to page tab and kept
        {
          i: 16,
          depth: 3,
          role: "AXGroup",
          subrole: "AXTabButton",
          title: "General",
          x: 200,
          y: 200,
          w: 90,
          h: 28,
        },
      ];

      const result: FilterInteractiveAxResult = filterInteractiveAxNodes(nodes);
      const stats: FilterInteractiveAxStats = result.stats;

      expect(stats.rawCount).toBe(16);
      expect(stats.droppedContainers).toBe(10);
      expect(stats.keptCount).toBe(5);

      const keptNodeIndices = result.entries.map((e) => e.nodeIndex);
      expect(keptNodeIndices).toEqual([11, 12, 14, 15, 16]);
      expect(result.entries.map((e) => e.markId)).toEqual([1, 2, 3, 4, 5]);
      expect(result.entries[3]).toMatchObject({
        markId: 4,
        nodeIndex: 15,
        role: "button",
        label: "Reply",
        frame: { x: 100, y: 200, w: 80, h: 32 },
        center: { x: 140, y: 216 },
        pressable: true,
      });
      expect(result.entries[4]?.role).toBe("page tab");
    });

    it("drops invalid/zero bounds and nodes outside the captured displayPoints rect", () => {
      const nodes: AxNodeInfo[] = [
        // Invalid bounds
        { i: 1, depth: 1, role: "AXButton", title: "Missing", x: 10, y: 10 },
        { i: 2, depth: 1, role: "AXButton", title: "ZeroW", x: 10, y: 10, w: 0, h: 20 },
        { i: 3, depth: 1, role: "AXButton", title: "NegH", x: 10, y: 10, w: 50, h: -4 },
        { i: 4, depth: 1, role: "AXButton", title: "NaN", x: Number.NaN, y: 10, w: 50, h: 20 },
        // Outside secondary display [1440..3360, 0..1080]
        { i: 5, depth: 1, role: "AXButton", title: "PrimaryDisplay", x: 100, y: 100, w: 80, h: 30 },
        {
          i: 6,
          depth: 1,
          role: "AXButton",
          title: "CenterOffRightEdge",
          x: 3355,
          y: 100,
          w: 40,
          h: 30,
        },
        // Inside secondary display (including slight left overhang whose center is inside)
        {
          i: 7,
          depth: 1,
          role: "AXButton",
          title: "EdgeOverlapVisible",
          x: 1436,
          y: 100,
          w: 80,
          h: 30,
        },
        {
          i: 8,
          depth: 1,
          role: "AXButton",
          title: "OnSecondary",
          x: 1600,
          y: 200,
          w: 100,
          h: 32,
          pressable: true,
        },
      ];

      const options: FilterInteractiveAxOptions = {
        displayPoints: { x: 1440, y: 0, w: 1920, h: 1080 },
      };
      const result = filterInteractiveAxNodes(nodes, options);

      expect(result.stats.droppedInvalidBounds).toBe(4);
      expect(result.stats.droppedOutOfDisplay).toBe(2);
      expect(result.stats.keptCount).toBe(2);
      expect(result.entries.map((e) => e.label)).toEqual(["EdgeOverlapVisible", "OnSecondary"]);
    });

    it("deduplicates coincident overlapping controls keeping the more specific, pressable, labeled node", () => {
      const nodes: AxNodeInfo[] = [
        // Low-priority rescued group appears FIRST at center (200, 120)
        {
          i: 1,
          depth: 2,
          role: "AXGroup",
          title: "Send",
          x: 150,
          y: 100,
          w: 100,
          h: 40,
          pressable: false,
        },
        // Unlabeled button at center (201, 120) — within 3pt
        {
          i: 2,
          depth: 3,
          role: "AXButton",
          x: 151,
          y: 100,
          w: 100,
          h: 40,
          pressable: true,
        },
        // Labeled pressable button at center (201, 121) — highest specificity
        {
          i: 3,
          depth: 4,
          role: "AXButton",
          title: "Send",
          x: 161,
          y: 105,
          w: 80,
          h: 32,
          pressable: true,
        },
        // Pressable static text inside the same button at center (200, 121)
        {
          i: 4,
          depth: 5,
          role: "AXStaticText",
          title: "Send",
          x: 180,
          y: 113,
          w: 40,
          h: 16,
          pressable: true,
        },
        // Distinct neighbor button 20pt away at center (220, 121) -> must be kept
        {
          i: 5,
          depth: 4,
          role: "AXButton",
          title: "Cancel",
          x: 200,
          y: 105,
          w: 40,
          h: 32,
          pressable: true,
        },
      ];

      const result = filterInteractiveAxNodes(nodes);
      expect(result.stats.droppedDuplicates).toBe(3);
      expect(result.stats.keptCount).toBe(2);
      expect(result.entries.map((e) => e.nodeIndex)).toEqual([3, 5]);
      expect(result.entries[0]?.role).toBe("button");
      expect(result.entries[0]?.label).toBe("Send");
    });

    it("caps at maxControls (default 120) prioritizing pressable & labeled controls in stable reading order", () => {
      const nodes: AxNodeInfo[] = [];
      // 100 low-priority unlabeled table cells at top of screen
      for (let i = 0; i < 100; i++) {
        nodes.push({
          i: i + 1,
          depth: 2,
          role: "AXCell",
          x: (i % 10) * 60,
          y: Math.floor(i / 10) * 20,
          w: 50,
          h: 16,
        });
      }
      // 50 high-priority pressable labeled buttons below them
      for (let i = 0; i < 50; i++) {
        nodes.push({
          i: 200 + i,
          depth: 3,
          role: "AXButton",
          title: `Action ${i + 1}`,
          x: (i % 10) * 100,
          y: 300 + Math.floor(i / 10) * 40,
          w: 80,
          h: 30,
          pressable: true,
        });
      }

      // Default cap is 120
      const defaultResult = filterInteractiveAxNodes(nodes);
      expect(defaultResult.stats.keptCount).toBe(120);
      expect(defaultResult.stats.truncatedCount).toBe(30);
      // All 50 pressable labeled buttons must survive the 120 cap
      const survivingButtons = defaultResult.entries.filter((e) => e.role === "button");
      expect(survivingButtons).toHaveLength(50);

      // Custom cap of 10 retains ONLY pressable labeled buttons
      const tightResult = filterInteractiveAxNodes(nodes, { maxControls: 10 });
      expect(tightResult.entries).toHaveLength(10);
      expect(tightResult.entries.every((e) => e.role === "button" && e.pressable)).toBe(true);
      expect(tightResult.entries.map((e) => e.markId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

      // Reading order: row bands non-decreasing, left-to-right within same band
      for (let i = 1; i < tightResult.entries.length; i++) {
        const prev = tightResult.entries[i - 1]!;
        const curr = tightResult.entries[i]!;
        const prevBand = Math.floor(prev.center.y / 12);
        const currBand = Math.floor(curr.center.y / 12);
        expect(currBand).toBeGreaterThanOrEqual(prevBand);
        if (currBand === prevBand) {
          expect(curr.center.x).toBeGreaterThanOrEqual(prev.center.x);
        }
      }
    });

    it("never leaks node.value from password or credential fields into labels or compact legends", () => {
      const nodes: AxNodeInfo[] = [
        {
          i: 1,
          depth: 3,
          role: "AXSecureTextField",
          value: "s3cr3t-password-1",
          x: 100,
          y: 100,
          w: 220,
          h: 28,
        },
        {
          i: 2,
          depth: 3,
          role: "AXTextField",
          subrole: "AXSecureTextField",
          title: "Master Password",
          value: "s3cr3t-password-2",
          x: 100,
          y: 150,
          w: 220,
          h: 28,
        },
        {
          i: 3,
          depth: 3,
          role: "password",
          description: "",
          value: "s3cr3t-password-3",
          x: 100,
          y: 200,
          w: 220,
          h: 28,
        },
        {
          i: 4,
          depth: 3,
          role: "passwordbox",
          value: "s3cr3t-password-4",
          x: 100,
          y: 250,
          w: 220,
          h: 28,
        },
        // Regular non-credential text field still falls back to value when title/description are absent
        {
          i: 5,
          depth: 3,
          role: "AXTextField",
          value: "hello@example.com",
          x: 100,
          y: 300,
          w: 220,
          h: 28,
        },
      ];

      const result = filterInteractiveAxNodes(nodes);
      expect(result.entries).toHaveLength(5);
      expect(result.entries[0]?.role).toBe("password text");
      expect(result.entries[0]?.label).toBe("");
      expect(result.entries[1]?.role).toBe("password text");
      expect(result.entries[1]?.label).toBe("Master Password");
      expect(result.entries[2]?.label).toBe("");
      expect(result.entries[3]?.label).toBe("");
      expect(result.entries[4]?.label).toBe("hello@example.com");

      const legend = formatCompactAxLegend(result.entries);
      expect(legend).not.toContain("s3cr3t-password");
      expect(legend).toContain(`[1] password text [210,114]`);
      expect(legend).toContain(`[2] password text "Master Password" [210,164]`);
      expect(legend).toContain(`[5] text "hello@example.com" [210,314]`);
    });
  });

  describe("formatCompactAxLegend", () => {
    it('formats ultra-compact lines matching `[markId] role "label" [cx,cy]`', () => {
      const entries: SetOfMarkEntry[] = [
        {
          markId: 1,
          nodeIndex: 12,
          role: "button",
          label: "Reply",
          frame: { x: 1200, y: 796, w: 80, h: 32 },
          center: { x: 1240, y: 812 },
          pressable: true,
        },
        {
          markId: 2,
          nodeIndex: 14,
          role: "text",
          label: "",
          frame: { x: 20, y: 40, w: 200, h: 28 },
          center: { x: 120.4, y: 54.6 },
          pressable: false,
        },
        {
          markId: 3,
          nodeIndex: 18,
          role: "link",
          label: 'Read "Release Notes"\nfor   v2.0',
          frame: { x: 300, y: 80, w: 120, h: 20 },
          center: { x: 360, y: 90 },
          pressable: true,
        },
      ];

      expect(formatCompactAxLegend(entries)).toBe(
        [
          `[1] button "Reply" [1240,812]`,
          `[2] text [120,55]`,
          `[3] link "Read 'Release Notes' for v2.0" [360,90]`,
        ].join("\n"),
      );

      const legendOpts: FormatCompactAxLegendOptions = { maxLabelLength: 12 };
      expect(formatCompactAxLegend([entries[2]!], legendOpts)).toBe(
        `[3] link "Read 'Relea…" [360,90]`,
      );
      expect(formatCompactAxLegend([])).toBe("");
    });
  });

  describe("drawSetOfMarkOverlay", () => {
    it("maps global points to screenshot pixels, draws bounding boxes and numbered pills, and preserves background", () => {
      const bg: readonly [number, number, number] = [245, 245, 245];
      const baseImg = makeSolidImage(600, 400, bg, 3);
      const base64 = encodePng(baseImg).toString("base64");

      const mapping: ScreenMapping = {
        displayId: 2,
        points: { x: 1440, y: 100, w: 1200, h: 800 },
        width: 600,
        height: 400,
        scale: 0.5,
      };

      const entries: SetOfMarkEntry[] = [
        {
          markId: 1,
          nodeIndex: 10,
          role: "button",
          label: "Send",
          // Pixel rect: x0=(1640-1440)*0.5=100, y0=(300-100)*0.5=100, w=100, h=40 -> [100..199, 100..139]
          frame: { x: 1640, y: 300, w: 200, h: 80 },
          center: { x: 1740, y: 340 },
          pressable: true,
        },
        {
          markId: 2,
          nodeIndex: 11,
          role: "text",
          label: "Search",
          // Pixel rect: x0=300, y0=200, w=120, h=30 -> [300..419, 200..229]
          frame: { x: 2040, y: 500, w: 240, h: 60 },
          center: { x: 2160, y: 530 },
          pressable: false,
        },
      ];

      const overlayOpts: DrawSetOfMarkOverlayOptions = { borderWidth: 2, fontScale: 2 };
      const annotated = drawSetOfMarkOverlay(base64, entries, mapping, overlayOpts);
      expect(annotated).not.toBe(base64);

      const decoded = decodePng(annotated);
      expect(decoded).not.toBeNull();
      expect(decoded!.width).toBe(600);
      expect(decoded!.height).toBe(400);

      // Untouched background far from marks stays pristine
      expect(pixelAt(decoded!, 10, 10)).toEqual(bg);
      expect(pixelAt(decoded!, 580, 380)).toEqual(bg);

      // Button 1 box outline is crimson (high R, low G/B)
      const [br, bgc, bb] = pixelAt(decoded!, 150, 100);
      expect(br).toBeGreaterThan(200);
      expect(bgc).toBeLessThan(80);
      expect(bb).toBeLessThan(80);

      // Text field 2 box outline is vivid blue (low R, high B)
      const [tr, _tg, tb] = pixelAt(decoded!, 360, 200);
      expect(tb).toBeGreaterThan(200);
      expect(tr).toBeLessThan(80);

      // Tag pill for mark 1 sits just above box 1 (y < 100) with crisp white digit pixels inside
      const pillRegionChanged = countModifiedPixels(decoded!, bg, 100, 80, 125, 99);
      expect(pillRegionChanged).toBeGreaterThan(50);

      // Interior center of box 1 remains untouched (no opaque fill obscuring button content)
      expect(pixelAt(decoded!, 150, 120)).toEqual(bg);
    });

    it("clips partially off-screen frames and keeps tag pills inside image bounds without overlapping adjacent pills", () => {
      const bg: readonly [number, number, number] = [240, 240, 240];
      const baseImg = makeSolidImage(240, 160, bg, 4); // also exercises RGBA path
      const base64 = encodePng(baseImg).toString("base64");

      const mapping = {
        points: { x: 0, y: 0, w: 240, h: 160 },
        scale: 1,
      };

      const entries: SetOfMarkEntry[] = [
        // Partially off top-left edge: pill must clamp inside [0..width-1, 0..height-1]
        {
          markId: 1,
          nodeIndex: 1,
          role: "button",
          label: "Close",
          frame: { x: -10, y: -6, w: 30, h: 24 },
          center: { x: 5, y: 6 },
          pressable: true,
        },
        // Two tightly packed adjacent buttons: second pill should avoid overlapping first pill
        {
          markId: 2,
          nodeIndex: 2,
          role: "button",
          label: "A",
          frame: { x: 80, y: 60, w: 12, h: 20 },
          center: { x: 86, y: 70 },
          pressable: true,
        },
        {
          markId: 3,
          nodeIndex: 3,
          role: "link",
          label: "B",
          frame: { x: 93, y: 60, w: 12, h: 20 },
          center: { x: 99, y: 70 },
          pressable: true,
        },
        // Completely off-screen -> skipped safely
        {
          markId: 4,
          nodeIndex: 4,
          role: "button",
          label: "Offscreen",
          frame: { x: 400, y: 400, w: 50, h: 30 },
          center: { x: 425, y: 415 },
          pressable: true,
        },
      ];

      const annotated = drawSetOfMarkOverlay(base64, entries, mapping, {
        fontScale: 1,
        borderWidth: 1,
      });
      const decoded = decodePng(annotated);
      expect(decoded).not.toBeNull();
      expect(decoded!.channels).toBe(4);

      // Top-left corner has clipped box/pill painted inside bounds
      expect(countModifiedPixels(decoded!, bg, 0, 0, 20, 20)).toBeGreaterThan(20);

      // Mark 2 places its pill above (y: 51..59); Mark 3 avoids overlapping Mark 2's pill
      // by picking an alternate non-overlapping slot (e.g. inside/below/right of box 3).
      // Verify BOTH crimson (mark 2) and purple (mark 3) pixels exist in the vicinity.
      let sawCrimson = false;
      let sawPurple = false;
      for (let y = 40; y <= 100; y++) {
        for (let x = 65; x <= 130; x++) {
          const [r, g, b] = pixelAt(decoded!, x, y);
          if (r > 200 && g < 70 && b < 70) sawCrimson = true;
          if (r > 130 && r < 170 && g < 80 && b > 200) sawPurple = true;
        }
      }
      expect(sawCrimson).toBe(true);
      expect(sawPurple).toBe(true);
    });

    it("fails safe by returning original pngBase64 on empty entries, corrupt PNG, invalid scale, or all off-screen marks", () => {
      const base64 = encodePng(makeSolidImage(100, 80, [200, 200, 200])).toString("base64");
      const mapping = { points: { x: 0, y: 0, w: 100, h: 80 }, scale: 1 };
      const sampleEntry: SetOfMarkEntry = {
        markId: 1,
        nodeIndex: 1,
        role: "button",
        label: "OK",
        frame: { x: 10, y: 10, w: 40, h: 20 },
        center: { x: 30, y: 20 },
        pressable: true,
      };

      expect(drawSetOfMarkOverlay(base64, [], mapping)).toBe(base64);
      expect(drawSetOfMarkOverlay("not-a-valid-png", [sampleEntry], mapping)).toBe(
        "not-a-valid-png",
      );
      expect(
        drawSetOfMarkOverlay(base64, [sampleEntry], { points: mapping.points, scale: 0 }),
      ).toBe(base64);
      expect(drawSetOfMarkOverlay(base64, [sampleEntry], mapping, { maxMarks: 0 })).toBe(base64);

      const offscreenEntry: SetOfMarkEntry = {
        ...sampleEntry,
        frame: { x: 500, y: 500, w: 40, h: 20 },
        center: { x: 520, y: 510 },
      };
      expect(drawSetOfMarkOverlay(base64, [offscreenEntry], mapping)).toBe(base64);
    });
  });

  describe("COMPACT_SHOT_BUDGET", () => {
    it("exports compact budget without altering default or quick budgets", () => {
      expect(COMPACT_SHOT_BUDGET).toEqual({ maxLongEdge: 1280, maxPixels: 1_050_000 });
      expect(DEFAULT_SHOT_BUDGET).toEqual({ maxLongEdge: 2000, maxPixels: 2_500_000 });
      expect(QUICK_SHOT_BUDGET).toEqual({ maxLongEdge: 2000, maxPixels: 1_100_000 });

      const retinaScale = fitScale(2560, 1440, COMPACT_SHOT_BUDGET);
      expect(Math.round(2560 * retinaScale)).toBeLessThanOrEqual(COMPACT_SHOT_BUDGET.maxLongEdge);
      expect(Math.round(2560 * retinaScale) * Math.round(1440 * retinaScale)).toBeLessThanOrEqual(
        COMPACT_SHOT_BUDGET.maxPixels,
      );

      // Never upscales smaller frames
      expect(fitScale(1000, 600, COMPACT_SHOT_BUDGET)).toBe(1);
    });
  });

  describe("BROWSER_DOM_SOM_QUERY_JS", () => {
    interface MockDomElement {
      readonly nodeType: number;
      readonly tagName: string;
      readonly id: string;
      readonly hidden: boolean;
      readonly clientWidth: number;
      readonly clientHeight: number;
      readonly parentElement: MockDomElement | null;
      readonly innerText: string;
      readonly textContent: string;
      readonly type?: string;
      readonly value?: string;
      readonly selectedOptions?: ReadonlyArray<{ readonly textContent: string }>;
      readonly style: Readonly<Record<string, string>>;
      readonly attrs: Readonly<Record<string, string>>;
      readonly rect: {
        readonly left: number;
        readonly top: number;
        readonly right: number;
        readonly bottom: number;
        readonly width: number;
        readonly height: number;
      };
      getAttribute: (name: string) => string | null;
      getBoundingClientRect: () => MockDomElement["rect"];
    }

    function makeMockElement(overrides: {
      tagName?: string;
      id?: string;
      hidden?: boolean;
      clientWidth?: number;
      clientHeight?: number;
      parentElement?: MockDomElement | null;
      innerText?: string;
      textContent?: string;
      type?: string;
      value?: string;
      selectedOptions?: ReadonlyArray<{ readonly textContent: string }>;
      style?: Record<string, string>;
      attrs?: Record<string, string>;
      rect?: Partial<MockDomElement["rect"]>;
      onValueRead?: () => void;
    }): MockDomElement {
      const left = overrides.rect?.left ?? 20;
      const top = overrides.rect?.top ?? 20;
      const width = overrides.rect?.width ?? 120;
      const height = overrides.rect?.height ?? 32;
      const rect = {
        left,
        top,
        width,
        height,
        right: overrides.rect?.right ?? left + width,
        bottom: overrides.rect?.bottom ?? top + height,
      };
      const attrs = overrides.attrs ?? {};
      const el: MockDomElement = {
        nodeType: 1,
        tagName: (overrides.tagName ?? "button").toUpperCase(),
        id: overrides.id ?? "",
        hidden: overrides.hidden ?? false,
        clientWidth: overrides.clientWidth ?? width,
        clientHeight: overrides.clientHeight ?? height,
        parentElement: overrides.parentElement ?? null,
        innerText: overrides.innerText ?? "",
        textContent: overrides.textContent ?? overrides.innerText ?? "",
        ...(overrides.type !== undefined ? { type: overrides.type } : {}),
        ...(overrides.selectedOptions !== undefined
          ? { selectedOptions: overrides.selectedOptions }
          : {}),
        style: {
          display: "block",
          visibility: "visible",
          opacity: "1",
          fontSize: "14px",
          color: "rgb(20, 20, 20)",
          clip: "auto",
          clipPath: "none",
          textIndent: "0px",
          overflow: "visible",
          overflowX: "visible",
          overflowY: "visible",
          ...overrides.style,
        },
        attrs,
        rect,
        getAttribute(name: string) {
          return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name]! : null;
        },
        getBoundingClientRect() {
          return rect;
        },
      };

      if (overrides.onValueRead) {
        const spy = overrides.onValueRead;
        const secretVal = overrides.value ?? "";
        Object.defineProperty(el, "value", {
          configurable: true,
          enumerable: true,
          get() {
            spy();
            return secretVal;
          },
        });
      } else if (overrides.value !== undefined) {
        Object.defineProperty(el, "value", {
          configurable: true,
          enumerable: true,
          value: overrides.value,
        });
      }

      return el;
    }

    function runDomQuery(
      elements: ReadonlyArray<MockDomElement>,
      winOverrides: Partial<{
        screenX: number;
        screenY: number;
        outerWidth: number;
        outerHeight: number;
        innerWidth: number;
        innerHeight: number;
      }> = {},
    ): { readonly snapshot: BrowserDomSomSnapshot; readonly queriedSelector: string } {
      let queriedSelector = "";
      const mockWindow = {
        screenX: 100,
        screenY: 40,
        outerWidth: 1200,
        outerHeight: 880,
        innerWidth: 1200,
        innerHeight: 800,
        ...winOverrides,
      };
      const mockDocument = {
        documentElement: {
          clientWidth: mockWindow.innerWidth,
          clientHeight: mockWindow.innerHeight,
        },
        querySelectorAll(selector: string) {
          queriedSelector = selector;
          return elements;
        },
      };
      const rawJson = new Function(
        "window",
        "document",
        "getComputedStyle",
        `return ${BROWSER_DOM_SOM_QUERY_JS};`,
      )(mockWindow, mockDocument, (el: MockDomElement) => el.style) as string;

      return {
        snapshot: JSON.parse(rawJson) as BrowserDomSomSnapshot,
        queriedSelector,
      };
    }

    it("filters hidden/trapped/off-viewport nodes, never reads password/secret values, and caps at 80 elements", () => {
      let passwordValueAccessed = false;
      let tokenValueAccessed = false;
      let autocompletePasswordAccessed = false;

      const visibleButton = makeMockElement({
        tagName: "button",
        innerText: "Reset Password",
        rect: { left: 20, top: 20, width: 140, height: 32 },
      });
      const submitInput = makeMockElement({
        tagName: "input",
        type: "submit",
        attrs: { type: "submit" },
        value: "Sign In",
        rect: { left: 180, top: 20, width: 90, height: 32 },
      });
      const passwordInput = makeMockElement({
        tagName: "input",
        type: "password",
        attrs: { type: "password", placeholder: "Master Password" },
        value: "s3cr3t-password-never-read",
        rect: { left: 20, top: 70, width: 220, height: 32 },
        onValueRead: () => {
          passwordValueAccessed = true;
        },
      });
      const tokenInput = makeMockElement({
        tagName: "input",
        type: "text",
        attrs: { type: "text", name: "api_token", "aria-label": "API Token" },
        value: "sk-live-secret-token",
        rect: { left: 20, top: 120, width: 220, height: 32 },
        onValueRead: () => {
          tokenValueAccessed = true;
        },
      });
      const autocompletePwInput = makeMockElement({
        tagName: "input",
        type: "text",
        attrs: { type: "text", autocomplete: "current-password" },
        value: "hidden-pw-value",
        rect: { left: 20, top: 170, width: 220, height: 32 },
        onValueRead: () => {
          autocompletePasswordAccessed = true;
        },
      });
      const secretContentEditable = makeMockElement({
        tagName: "div",
        attrs: { contenteditable: "true", role: "textbox", "aria-label": "Recovery Secret" },
        innerText: "do-not-leak-recovery-phrase",
        rect: { left: 20, top: 220, width: 220, height: 32 },
      });
      // CSS hiding traps & off-viewport nodes -> must all be dropped
      const hiddenDisplay = makeMockElement({
        tagName: "button",
        innerText: "Hidden",
        style: { display: "none" },
      });
      const srOnlyTrap = makeMockElement({
        tagName: "a",
        innerText: "Trap",
        clientWidth: 1,
        clientHeight: 1,
        rect: { left: 10, top: 10, width: 1, height: 1 },
        style: { overflow: "hidden", clip: "rect(0px, 0px, 0px, 0px)" },
      });
      const clipPathTrap = makeMockElement({
        tagName: "button",
        innerText: "Clipped",
        style: { clipPath: "inset(100%)" },
      });
      const ariaHidden = makeMockElement({
        tagName: "button",
        innerText: "AriaHidden",
        attrs: { "aria-hidden": "true" },
      });
      const offViewportBelow = makeMockElement({
        tagName: "a",
        innerText: "BelowFold",
        rect: { left: 40, top: 820, width: 100, height: 24 },
      });

      const { snapshot, queriedSelector } = runDomQuery([
        visibleButton,
        submitInput,
        passwordInput,
        tokenInput,
        autocompletePwInput,
        secretContentEditable,
        hiddenDisplay,
        srOnlyTrap,
        clipPathTrap,
        ariaHidden,
        offViewportBelow,
      ]);

      expect(queriedSelector).toContain("a[href]");
      expect(queriedSelector).toContain('input:not([type="hidden"])');
      expect(queriedSelector).toContain('[contenteditable="true"]');

      expect(snapshot.screenX).toBe(100);
      expect(snapshot.screenY).toBe(40);
      expect(snapshot.outerWidth).toBe(1200);
      expect(snapshot.outerHeight).toBe(880);
      expect(snapshot.innerWidth).toBe(1200);
      expect(snapshot.innerHeight).toBe(800);

      expect(passwordValueAccessed).toBe(false);
      expect(tokenValueAccessed).toBe(false);
      expect(autocompletePasswordAccessed).toBe(false);

      expect(snapshot.elements).toHaveLength(6);
      expect(snapshot.elements.map((e) => e.label)).toEqual([
        "Reset Password",
        "Sign In",
        "Master Password",
        "API Token",
        "",
        "Recovery Secret",
      ]);

      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain("s3cr3t-password-never-read");
      expect(serialized).not.toContain("sk-live-secret-token");
      expect(serialized).not.toContain("hidden-pw-value");
      expect(serialized).not.toContain("do-not-leak-recovery-phrase");

      // Cap at 80 elements even when 110 visible elements exist
      const manyButtons = Array.from({ length: 110 }, (_, idx) =>
        makeMockElement({
          tagName: "button",
          innerText: `Btn ${idx + 1}`,
          rect: { left: (idx % 10) * 100, top: Math.floor(idx / 10) * 40, width: 80, height: 28 },
        }),
      );
      const capped = runDomQuery(manyButtons).snapshot;
      expect(capped.elements).toHaveLength(80);
    });
  });

  describe("mergeBrowserDomIntoSetOfMark", () => {
    const baseSnapshot = (
      elements: ReadonlyArray<BrowserDomSomElement>,
      overrides: Partial<BrowserDomSomSnapshot> = {},
    ): BrowserDomSomSnapshot => ({
      screenX: 100,
      screenY: 40,
      outerWidth: 1200,
      outerHeight: 880,
      innerWidth: 1200,
      innerHeight: 800,
      elements,
      ...overrides,
    });

    it("maps viewport rects to global points using screenX/screenY + chromeTop and continues sequential markIds with nodeIndex -1", () => {
      const axEntries: SetOfMarkEntry[] = [
        {
          markId: 1,
          nodeIndex: 10,
          role: "button",
          label: "Back",
          frame: { x: 112, y: 52, w: 28, h: 28 },
          center: { x: 126, y: 66 },
          pressable: true,
        },
        {
          markId: 2,
          nodeIndex: 14,
          role: "text",
          label: "Address",
          frame: { x: 200, y: 50, w: 600, h: 30 },
          center: { x: 500, y: 65 },
          pressable: false,
        },
      ];

      // chromeTop = max(0, 880 - 800) = 80 -> viewport origin = (100, 120)
      const dom = baseSnapshot([
        { tag: "a", role: "", type: "", label: "Pricing", x: 50, y: 30, w: 80, h: 24 },
        { tag: "button", role: "", type: "", label: "Start Trial", x: 180, y: 30, w: 120, h: 32 },
        { tag: "input", role: "", type: "checkbox", label: "Remember", x: 50, y: 90, w: 20, h: 20 },
        { tag: "div", role: "tab", type: "", label: "Overview", x: 120, y: 90, w: 90, h: 28 },
      ]);

      const merged = mergeBrowserDomIntoSetOfMark(axEntries, dom);
      expect(merged).toHaveLength(6);

      // Existing AX entries stay untouched at the front
      expect(merged[0]).toEqual(axEntries[0]);
      expect(merged[1]).toEqual(axEntries[1]);

      // Appended DOM-only entries have sequential markIds, nodeIndex: -1, pressable: true
      expect(merged[2]).toEqual({
        markId: 3,
        nodeIndex: -1,
        role: "link",
        label: "Pricing",
        frame: { x: 150, y: 150, w: 80, h: 24 },
        center: { x: 190, y: 162 },
        pressable: true,
      });
      expect(merged[3]).toEqual({
        markId: 4,
        nodeIndex: -1,
        role: "button",
        label: "Start Trial",
        frame: { x: 280, y: 150, w: 120, h: 32 },
        center: { x: 340, y: 166 },
        pressable: true,
      });
      expect(merged[4]).toMatchObject({
        markId: 5,
        nodeIndex: -1,
        role: "check box",
        label: "Remember",
        frame: { x: 150, y: 210, w: 20, h: 20 },
        center: { x: 160, y: 220 },
        pressable: true,
      });
      expect(merged[5]).toMatchObject({
        markId: 6,
        nodeIndex: -1,
        role: "page tab",
        label: "Overview",
        pressable: true,
      });

      // Negative secondary-monitor screenX and outerHeight < innerHeight (chromeTop clamped to 0)
      const leftMonitorDom = baseSnapshot(
        [{ tag: "button", role: "", type: "", label: "Save", x: 40, y: 20, w: 100, h: 30 }],
        { screenX: -1440, screenY: 10, outerHeight: 780, innerHeight: 800 },
      );
      const leftMerged = mergeBrowserDomIntoSetOfMark([], leftMonitorDom);
      expect(leftMerged).toEqual([
        {
          markId: 1,
          nodeIndex: -1,
          role: "button",
          label: "Save",
          frame: { x: -1400, y: 30, w: 100, h: 30 },
          center: { x: -1350, y: 45 },
          pressable: true,
        },
      ]);
    });

    it("clamps partially overhanging DOM rects and drops out-of-window, out-of-viewport, and bogus DOM rects fail-safe", () => {
      const dom = baseSnapshot([
        // Fully inside windowBounds { x: 100, y: 40, w: 900, h: 700 } (x: 100..1000, y: 40..740)
        // viewport origin = (100, 120) -> global [200..300, 170..202]
        { tag: "button", label: "Inside", x: 100, y: 50, w: 100, h: 32 },
        // Slightly overhangs right window edge: global [860..1020, 170..202], raw center 940 <= 1000 -> clamped to w=140
        { tag: "button", label: "OverhangClamped", x: 760, y: 50, w: 160, h: 32 },
        // Center outside windowBounds right edge: global [980..1080, 170..202], center 1030 > 1000 -> dropped
        { tag: "button", label: "OutsideRight", x: 880, y: 50, w: 100, h: 32 },
        // Below windowBounds bottom (740): global y = 120 + 650 = 770 -> dropped
        { tag: "button", label: "OutsideBottom", x: 100, y: 650, w: 100, h: 32 },
        // Bogus negative coordinates in browser chrome area (above viewport): el.y = -60, h = 30 -> dropped
        { tag: "button", label: "InChrome", x: 100, y: -60, w: 100, h: 30 },
        // Invalid NaN / zero / negative dimensions -> dropped
        { tag: "button", label: "NaNRect", x: Number.NaN, y: 50, w: 100, h: 32 },
        { tag: "button", label: "ZeroWidth", x: 100, y: 50, w: 0, h: 32 },
        { tag: "button", label: "NegHeight", x: 100, y: 50, w: 80, h: -10 },
      ]);

      const options: MergeBrowserDomOptions = {
        windowBounds: { x: 100, y: 40, w: 900, h: 700 },
        displayPoints: { x: 0, y: 0, w: 1440, h: 900 },
      };
      const merged = mergeBrowserDomIntoSetOfMark([], dom, options);
      expect(merged.map((e) => e.label)).toEqual(["Inside", "OverhangClamped"]);
      expect(merged[1]?.frame).toEqual({ x: 860, y: 170, w: 140, h: 32 });
      expect(merged[1]?.center).toEqual({ x: 930, y: 186 });

      // Completely disjoint windowBounds (e.g. bogus screenX mismatch) -> drops all DOM entries fail-safe
      const disjoint = mergeBrowserDomIntoSetOfMark([], dom, {
        windowBounds: { x: 3000, y: 0, w: 800, h: 600 },
      });
      expect(disjoint).toEqual([]);

      // Null/undefined/non-finite snapshot fails safe returning existing AX entries
      const axOnly: SetOfMarkEntry[] = [
        {
          markId: 1,
          nodeIndex: 5,
          role: "button",
          label: "Keep",
          frame: { x: 10, y: 10, w: 40, h: 20 },
          center: { x: 30, y: 20 },
          pressable: true,
        },
      ];
      expect(mergeBrowserDomIntoSetOfMark(axOnly, null)).toEqual(axOnly);
      expect(
        mergeBrowserDomIntoSetOfMark(axOnly, baseSnapshot(dom.elements, { screenX: Number.NaN })),
      ).toEqual(axOnly);
    });

    it("deduplicates DOM targets against AX within 10pt, deduplicates DOM-vs-DOM within 3pt, and caps at maxControls", () => {
      // Viewport origin = (0, 80)
      const axEntries: SetOfMarkEntry[] = [
        {
          markId: 1,
          nodeIndex: 7,
          role: "button",
          label: "Compose",
          frame: { x: 100, y: 180, w: 100, h: 40 },
          center: { x: 150, y: 200 },
          pressable: true,
        },
      ];

      const dom = baseSnapshot(
        [
          // Global center (156, 208): distance = hypot(6, 8) = 10pt -> deduped against AX!
          { tag: "button", label: "ComposeDup10pt", x: 106, y: 108, w: 100, h: 40 },
          // Global center (161, 200): distance = 11pt -> kept!
          { tag: "button", label: "Distinct11pt", x: 111, y: 100, w: 100, h: 40 },
          // Coincident DOM pair within 3pt at global center ~(400, 200):
          // Unlabeled wrapper link (larger area) + labeled inner button (smaller area) -> keeps labeled button
          { tag: "a", label: "", x: 350, y: 100, w: 100, h: 40 },
          { tag: "button", label: "Deploy", x: 361, y: 105, w: 80, h: 32 },
          // Neighbor 15pt away -> kept
          { tag: "a", label: "Docs", x: 460, y: 108, w: 60, h: 24 },
        ],
        { screenX: 0, screenY: 0, outerHeight: 880, innerHeight: 800 },
      );

      const merged = mergeBrowserDomIntoSetOfMark(axEntries, dom);
      expect(merged.map((e) => e.label)).toEqual(["Compose", "Distinct11pt", "Deploy", "Docs"]);
      expect(merged.map((e) => e.markId)).toEqual([1, 2, 3, 4]);
      expect(merged.map((e) => e.nodeIndex)).toEqual([7, -1, -1, -1]);

      // Tight maxControls cap retains AX entries and truncates remaining DOM entries
      const capped = mergeBrowserDomIntoSetOfMark(axEntries, dom, { maxControls: 3 });
      expect(capped).toHaveLength(3);
      expect(capped[0]?.nodeIndex).toBe(7);
      expect(capped.map((e) => e.markId)).toEqual([1, 2, 3]);

      // Default maxControls is 120 (e.g. 90 AX + 50 DOM -> 120 total)
      const ninetyAx: SetOfMarkEntry[] = Array.from({ length: 90 }, (_, idx) => ({
        markId: idx + 1,
        nodeIndex: idx + 1,
        role: "button",
        label: `AX ${idx + 1}`,
        frame: { x: (idx % 10) * 100, y: Math.floor(idx / 10) * 40, w: 60, h: 24 },
        center: { x: (idx % 10) * 100 + 30, y: Math.floor(idx / 10) * 40 + 12 },
        pressable: true,
      }));
      const fiftyDom = baseSnapshot(
        Array.from({ length: 50 }, (_, idx) => ({
          tag: "a",
          label: `Link ${idx + 1}`,
          x: (idx % 10) * 100,
          y: 420 + Math.floor(idx / 10) * 40,
          w: 60,
          h: 24,
        })),
        { screenX: 0, screenY: 0, outerHeight: 880, innerHeight: 800 },
      );
      const defaultCapped = mergeBrowserDomIntoSetOfMark(ninetyAx, fiftyDom);
      expect(defaultCapped).toHaveLength(120);
      expect(defaultCapped[89]?.markId).toBe(90);
      expect(defaultCapped[90]?.markId).toBe(91);
      expect(defaultCapped[90]?.nodeIndex).toBe(-1);
      expect(defaultCapped[119]?.markId).toBe(120);
    });

    it("never leaks text from password inputs or credential roles in merged entries or legends", () => {
      const dom = baseSnapshot(
        [
          {
            tag: "input",
            type: "password",
            role: "",
            label: "hunter2-secret-value",
            x: 40,
            y: 40,
            w: 220,
            h: 32,
          },
          {
            tag: "div",
            type: "",
            role: "passwordbox",
            label: "super-secret-pin",
            x: 40,
            y: 100,
            w: 220,
            h: 32,
          },
          {
            tag: "input",
            type: "text",
            role: "password",
            label: "top-secret-passphrase",
            x: 40,
            y: 160,
            w: 220,
            h: 32,
          },
          {
            tag: "input",
            type: "email",
            role: "",
            label: "alice@example.com",
            x: 40,
            y: 220,
            w: 220,
            h: 32,
          },
        ],
        { screenX: 0, screenY: 0, outerHeight: 800, innerHeight: 800 },
      );

      const merged = mergeBrowserDomIntoSetOfMark([], dom);
      expect(merged).toHaveLength(4);
      expect(merged[0]).toMatchObject({ role: "password text", label: "", nodeIndex: -1 });
      expect(merged[1]).toMatchObject({ role: "password text", label: "", nodeIndex: -1 });
      expect(merged[2]).toMatchObject({ role: "password text", label: "", nodeIndex: -1 });
      expect(merged[3]).toMatchObject({ role: "text", label: "alice@example.com", nodeIndex: -1 });

      const legend = formatCompactAxLegend(merged);
      expect(legend).not.toContain("hunter2-secret-value");
      expect(legend).not.toContain("super-secret-pin");
      expect(legend).not.toContain("top-secret-passphrase");
      expect(legend).toContain("[1] password text [150,56]");
      expect(legend).toContain('[4] text "alice@example.com" [150,236]');
    });

    it("renders PNG Set-of-Mark overlays cleanly for fused AX and DOM-only entries", () => {
      const bg: readonly [number, number, number] = [245, 245, 245];
      const baseImg = makeSolidImage(600, 400, bg, 3);
      const base64 = encodePng(baseImg).toString("base64");

      const mapping: ScreenMapping = {
        displayId: 1,
        points: { x: 0, y: 0, w: 600, h: 400 },
        width: 600,
        height: 400,
        scale: 1,
      };

      const axEntries: SetOfMarkEntry[] = [
        {
          markId: 1,
          nodeIndex: 12,
          role: "button",
          label: "Reload",
          frame: { x: 20, y: 20, w: 80, h: 30 },
          center: { x: 60, y: 35 },
          pressable: true,
        },
      ];

      // Browser window at (0, 0), chromeTop = 80 -> viewport origin (0, 80)
      const dom = baseSnapshot(
        [
          // Global frame: { x: 100, y: 160, w: 120, h: 32 } (purple link)
          { tag: "a", label: "Explore", x: 100, y: 80, w: 120, h: 32 },
          // Global frame: { x: 300, y: 240, w: 180, h: 34 } (blue text field)
          { tag: "input", type: "text", label: "Search docs", x: 300, y: 160, w: 180, h: 34 },
        ],
        {
          screenX: 0,
          screenY: 0,
          outerWidth: 600,
          outerHeight: 400,
          innerWidth: 600,
          innerHeight: 320,
        },
      );

      const fused = mergeBrowserDomIntoSetOfMark(axEntries, dom, {
        windowBounds: { x: 0, y: 0, w: 600, h: 400 },
        displayPoints: mapping.points,
      });
      expect(fused).toHaveLength(3);
      expect(fused.map((e) => e.markId)).toEqual([1, 2, 3]);
      expect(fused.map((e) => e.nodeIndex)).toEqual([12, -1, -1]);

      const annotated = drawSetOfMarkOverlay(base64, fused, mapping, {
        borderWidth: 2,
        fontScale: 2,
      });
      expect(annotated).not.toBe(base64);

      const decoded = decodePng(annotated);
      expect(decoded).not.toBeNull();

      // Mark 1 (AX button) outline at (60, 20) -> crimson
      const [bR, bG, bB] = pixelAt(decoded!, 60, 20);
      expect(bR).toBeGreaterThan(200);
      expect(bG).toBeLessThan(80);
      expect(bB).toBeLessThan(80);

      // Mark 2 (DOM-only link) outline at (160, 160) -> purple
      const [lR, lG, lB] = pixelAt(decoded!, 160, 160);
      expect(lR).toBeGreaterThan(120);
      expect(lG).toBeLessThan(80);
      expect(lB).toBeGreaterThan(200);

      // Mark 3 (DOM-only text input) outline at (390, 240) -> blue
      const [tR, _tG, tB] = pixelAt(decoded!, 390, 240);
      expect(tR).toBeLessThan(80);
      expect(tB).toBeGreaterThan(200);

      // Untouched background far from marks stays pristine
      expect(pixelAt(decoded!, 580, 380)).toEqual(bg);

      const legend = formatCompactAxLegend(fused);
      expect(legend).toBe(
        [
          '[1] button "Reload" [60,35]',
          '[2] link "Explore" [160,176]',
          '[3] text "Search docs" [390,257]',
        ].join("\n"),
      );
    });
  });
});
