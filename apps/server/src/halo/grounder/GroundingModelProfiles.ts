/**
 * Pure prompt builders, model-family auto-detection, candidate scoring, and
 * strict coordinate parsers for HALO's dual-model visual grounder.
 *
 * Supports dedicated GUI grounders (`ui-tars`, `groundgui`, `os-atlas`),
 * spatial Qwen-VL models (`qwen3-vl`, `qwen2.5-vl`, `qwen3.5`+), and generic
 * vision models (`gemma4`, `llava`, `pixtral`) with deterministic coordinate
 * space normalization (`norm1000` | `norm01` | `pixels` | `bbox`).
 *
 * @module halo/grounder/GroundingModelProfiles
 */
import type {
  HaloGrounderProfile,
  HaloPoint,
  HaloRect,
  InferenceServerModel,
} from "@alstead/contracts";

export type ResolvedGrounderProfile = Exclude<HaloGrounderProfile, "auto">;
export type GrounderCoordSpace = "norm1000" | "norm01" | "pixels";

export interface GroundingPromptInput {
  readonly profile: ResolvedGrounderProfile;
  readonly target: string;
  readonly role?: string | undefined;
  readonly regionHint?: string | undefined;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly isCropPass?: boolean | undefined;
}

export interface GroundingPromptMessages {
  readonly system: string;
  readonly user: string;
}

export interface ParsedGrounderHit {
  readonly found: true;
  readonly pixelX: number;
  readonly pixelY: number;
  readonly bboxPixels?: HaloRect | undefined;
  readonly confidence: number;
  readonly rawCoordSpace: GrounderCoordSpace;
}

export interface ParsedGrounderMiss {
  readonly found: false;
  readonly reason: string;
}

export type ParsedGrounderPrediction = ParsedGrounderHit | ParsedGrounderMiss;

const UI_TARS_PATTERN =
  /\b(?:ui[-_]?tars|os[-_]?atlas|uground|seeclick|aria[-_]?ui|showui|aguvis|omni[-_]?parser)\b/i;
const QWEN_VL_PATTERN =
  /(?:qwen(?:2\.5|3(?:\.\d+)?)[-_]?(?:vl|omni)|qwen3\.[568]|groundgui|gui[-_]?actor)/i;
const GENERAL_VISION_NAME_PATTERN =
  /(?:gemma[-_ ]?[34]|llava|pixtral|minicpm[-_]?v|llama[-_ ]?3\.2[-_ ]?vision|internvl|moondream|molmo|kimi[-_ ]?vl|glm[-_ ]?4\.?\d*v)/i;

/** Infers the best prompt/coordinate parser profile for a model ID when configured as `"auto"`. */
export function resolveGrounderProfile(
  modelId: string,
  configured: HaloGrounderProfile = "auto",
): ResolvedGrounderProfile {
  if (configured !== "auto") return configured;
  if (UI_TARS_PATTERN.test(modelId)) return "ui-tars";
  if (QWEN_VL_PATTERN.test(modelId)) return "qwen-vl";
  return "generic";
}

function parseParameterBillions(modelId: string): number | undefined {
  const match = /(?:^|[:\-_/@])(\d+(?:\.\d+)?)\s*b(?:$|[:\-_/@a-z])/i.exec(modelId);
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Scores an `InferenceServerModel` for suitability as a low-latency visual grounder.
 * Returns `null` when the model is known to be non-vision (`capabilities.image.supported === false`)
 * or has neither confirmed vision capability nor a recognized vision/grounding name.
 */
export function scoreGrounderModelCandidate(model: InferenceServerModel): number | null {
  const imageCap = model.capabilities?.image;
  if (imageCap?.supported === false) return null;

  const id = model.id;
  let score = 0;

  if (UI_TARS_PATTERN.test(id)) {
    score = 120;
  } else if (/groundgui|gui[-_]?actor/i.test(id)) {
    score = 115;
  } else if (/qwen(?:2\.5|3(?:\.\d+)?)[-_]?vl/i.test(id)) {
    score = 95;
  } else if (QWEN_VL_PATTERN.test(id)) {
    score = 82;
  } else if (GENERAL_VISION_NAME_PATTERN.test(id)) {
    score = 65;
  } else if (imageCap?.supported === true) {
    score = 55;
  } else {
    return null;
  }

  if (imageCap?.supported === true) {
    score += 10;
  }

  // Prefer fast 4B–14B grounders over 70B+ models so visual grounding stays sub-second and
  // co-resident with a larger Planner model on unified memory.
  const paramsB = parseParameterBillions(id);
  if (paramsB !== undefined) {
    if (paramsB >= 4 && paramsB <= 14) {
      score += 12;
    } else if (paramsB > 14 && paramsB <= 36) {
      score += 4;
    } else if (paramsB > 50) {
      score -= 15;
    }
  }

  // Penalize thinking-only and reasoning-heavy vision models so non-thinking instruct and
  // dedicated GUI grounders win auto-selection while still allowing a thinking VLM as a
  // last-resort fallback if it is the only vision model installed.
  if (/[-_:/]thinking\b/i.test(id)) {
    score -= 35;
  }
  if (model.reasoningEfforts && model.reasoningEfforts.length > 0) {
    score -= 12;
  }

  return score;
}

function buildTargetClause(input: GroundingPromptInput): string {
  const parts = [`Target element: ${input.target.trim()}`];
  if (input.role?.trim()) {
    parts.push(`Expected control role: ${input.role.trim()}`);
  }
  if (input.regionHint?.trim()) {
    parts.push(`Region hint: ${input.regionHint.trim()}`);
  }
  if (input.isCropPass) {
    parts.push(
      "Note: This image is a zoomed native-resolution crop around the candidate area. Locate the exact clickable center of the target inside this crop.",
    );
  }
  return parts.join("\n");
}

/** Builds a concise, profile-specific grounding prompt requesting deterministic coordinates. */
export function buildGroundingPrompt(input: GroundingPromptInput): GroundingPromptMessages {
  const targetClause = buildTargetClause(input);
  const dims = `${Math.round(input.imageWidth)}x${Math.round(input.imageHeight)}`;

  switch (input.profile) {
    case "ui-tars":
      return {
        system: [
          "You are a precision macOS GUI grounding specialist.",
          "Given a desktop screenshot and a target UI element description, output ONLY a single JSON object with the exact clickable center coordinate in normalized 0..1000 space (where 0,0 is top-left and 1000,1000 is bottom-right).",
          'If visible, reply ONLY with: {"found":true,"x":<0..1000>,"y":<0..1000>,"coord_space":"norm1000","confidence":<0..1>}',
          'If not visible, reply ONLY with: {"found":false,"reason":"not visible"}',
          "No prose, no markdown fences, no explanations.",
        ].join("\n"),
        user: `Screenshot size: ${dims} pixels.\n${targetClause}\nReturn the exact clickable center as JSON.`,
      };

    case "qwen-vl":
      return {
        system: [
          "You are a precise macOS GUI visual grounder.",
          "Locate the exact clickable center and bounding box of the requested UI control on the screenshot using normalized 0..1000 coordinates (x in [0,1000], y in [0,1000], origin at top-left).",
          'Reply ONLY with valid JSON: {"found":true,"x":<0..1000>,"y":<0..1000>,"bbox":[<x1>,<y1>,<x2>,<y2>],"coord_space":"norm1000","confidence":<0..1>}',
          'If the control is not visible, reply ONLY with: {"found":false,"reason":"not visible"}',
          "Output JSON only with no extra text.",
        ].join("\n"),
        user: `Image resolution: ${dims} px.\n${targetClause}`,
      };

    case "generic":
      return {
        system: [
          "You are a precise desktop UI visual grounder.",
          "Identify the exact clickable center of the requested UI element in the screenshot.",
          "Use normalized coordinates from 0 to 1000 where (0, 0) is the top-left corner and (1000, 1000) is the bottom-right corner.",
          'Return ONLY a single JSON object: {"found":true,"x":<0..1000>,"y":<0..1000>,"coord_space":"norm1000","confidence":<0..1>}',
          'If the element cannot be seen, return ONLY: {"found":false,"reason":"not visible"}',
        ].join("\n"),
        user: `Screenshot dimensions: ${dims} pixels.\n${targetClause}`,
      };
  }
}

function stripReasoningBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/giu, " ")
    .replace(/<thought>[\s\S]*?<\/thought>/giu, " ")
    .trim();
}

function clampConfidence(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value > 1 && value <= 100) return Math.max(0, Math.min(1, value / 100));
  return Math.max(0, Math.min(1, value));
}

function detectCoordSpace(
  rawX: number,
  rawY: number,
  explicit: unknown,
  profile: ResolvedGrounderProfile,
  imageWidth: number,
  imageHeight: number,
): GrounderCoordSpace {
  if (typeof explicit === "string") {
    const norm = explicit.trim().toLowerCase();
    if (norm === "norm1000" || norm === "normalized_1000" || norm === "0..1000") return "norm1000";
    if (norm === "norm01" || norm === "normalized" || norm === "0..1" || norm === "relative") {
      return "norm01";
    }
    if (norm === "pixels" || norm === "pixel" || norm === "px") return "pixels";
  }

  // Fractional values in [0, 1] (not integer 0/1) are 0..1 normalized.
  if (
    rawX >= 0 &&
    rawX <= 1 &&
    rawY >= 0 &&
    rawY <= 1 &&
    (rawX !== Math.trunc(rawX) || rawY !== Math.trunc(rawY))
  ) {
    return "norm01";
  }

  // Values strictly above 1000 can only be raw pixel coordinates.
  if (rawX > 1000 || rawY > 1000) {
    return "pixels";
  }

  // All our prompts explicitly instruct 0..1000 normalized coordinates; honor norm1000
  // unless an image is tiny and caller explicitly emitted pixel coordinates above 1000.
  if (profile === "ui-tars" || profile === "qwen-vl" || imageWidth > 0 || imageHeight > 0) {
    return "norm1000";
  }
  return "pixels";
}

function convertToPixels(
  rawX: number,
  rawY: number,
  space: GrounderCoordSpace,
  imageWidth: number,
  imageHeight: number,
): HaloPoint | null {
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return null;
  if (imageWidth <= 0 || imageHeight <= 0) return null;

  let px: number;
  let py: number;
  switch (space) {
    case "norm1000":
      if (rawX < 0 || rawX > 1000 || rawY < 0 || rawY > 1000) return null;
      px = (rawX / 1000) * imageWidth;
      py = (rawY / 1000) * imageHeight;
      break;
    case "norm01":
      if (rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1) return null;
      px = rawX * imageWidth;
      py = rawY * imageHeight;
      break;
    case "pixels":
      if (rawX < 0 || rawX > imageWidth || rawY < 0 || rawY > imageHeight) return null;
      px = rawX;
      py = rawY;
      break;
  }

  return {
    x: Math.max(0, Math.min(imageWidth - 1, Math.round(px))),
    y: Math.max(0, Math.min(imageHeight - 1, Math.round(py))),
  };
}

function convertBboxToPixels(
  bbox: readonly [number, number, number, number],
  space: GrounderCoordSpace,
  imageWidth: number,
  imageHeight: number,
): HaloRect | undefined {
  const [x1, y1, x2, y2] = bbox;
  const p1 = convertToPixels(Math.min(x1, x2), Math.min(y1, y2), space, imageWidth, imageHeight);
  const p2 = convertToPixels(Math.max(x1, x2), Math.max(y1, y2), space, imageWidth, imageHeight);
  if (!p1 || !p2) return undefined;
  return {
    x: p1.x,
    y: p1.y,
    w: Math.max(1, p2.x - p1.x),
    h: Math.max(1, p2.y - p1.y),
  };
}

function extractJsonCandidates(text: string): ReadonlyArray<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const trimmed = text.trim();
  const tryParse = (candidate: string) => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed fragments.
    }
  };

  tryParse(trimmed);
  if (out.length > 0) return out;

  // Scan balanced brace blocks so markdown fences or surrounding prose don't break parsing.
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        tryParse(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

function readNumberPair(value: unknown): readonly [number, number] | undefined {
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1])
  ) {
    return [value[0], value[1]];
  }
  return undefined;
}

function readBboxQuad(value: unknown): readonly [number, number, number, number] | undefined {
  if (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    return [value[0] as number, value[1] as number, value[2] as number, value[3] as number];
  }
  return undefined;
}

/**
 * Parses a visual grounder's response into validated screenshot pixel coordinates.
 * Handles strict JSON, Qwen `bbox_2d` / `<point>` tags, and UI-TARS `start_box='(x,y)'` outputs.
 */
export function parseGroundingResponse(
  rawText: string,
  profile: ResolvedGrounderProfile,
  imageWidth: number,
  imageHeight: number,
): ParsedGrounderPrediction {
  const cleaned = stripReasoningBlocks(rawText);
  if (!cleaned) {
    return { found: false, reason: "empty grounder response" };
  }

  // 1. Check structured JSON objects (prefer the last valid object if multiple appear).
  const jsonObjects = extractJsonCandidates(cleaned);
  for (let i = jsonObjects.length - 1; i >= 0; i--) {
    const obj = jsonObjects[i]!;
    if (obj.found === false || obj.not_found === true) {
      const reason =
        typeof obj.reason === "string" && obj.reason.trim().length > 0
          ? obj.reason.trim().slice(0, 120)
          : "target not visible";
      return { found: false, reason };
    }

    const bboxQuad =
      readBboxQuad(obj.bbox) ?? readBboxQuad(obj.bbox_2d) ?? readBboxQuad(obj.box_2d);
    let rawPair: readonly [number, number] | undefined;
    if (
      typeof obj.x === "number" &&
      typeof obj.y === "number" &&
      Number.isFinite(obj.x) &&
      Number.isFinite(obj.y)
    ) {
      rawPair = [obj.x, obj.y];
    } else {
      rawPair =
        readNumberPair(obj.point) ??
        readNumberPair(obj.coordinate) ??
        readNumberPair(obj.coordinates) ??
        (bboxQuad ? [(bboxQuad[0] + bboxQuad[2]) / 2, (bboxQuad[1] + bboxQuad[3]) / 2] : undefined);
    }

    if (rawPair) {
      const space = detectCoordSpace(
        rawPair[0],
        rawPair[1],
        obj.coord_space ?? obj.coordSpace,
        profile,
        imageWidth,
        imageHeight,
      );
      const pt = convertToPixels(rawPair[0], rawPair[1], space, imageWidth, imageHeight);
      if (!pt) {
        return { found: false, reason: "predicted coordinates out of image bounds" };
      }
      const bboxPixels = bboxQuad
        ? convertBboxToPixels(bboxQuad, space, imageWidth, imageHeight)
        : undefined;
      return {
        found: true,
        pixelX: pt.x,
        pixelY: pt.y,
        ...(bboxPixels ? { bboxPixels } : {}),
        confidence: clampConfidence(obj.confidence, 0.8),
        rawCoordSpace: space,
      };
    }
  }

  if (/\b(?:not[_\s-]?found|not\s+visible)\b/i.test(cleaned)) {
    return { found: false, reason: "target not visible" };
  }

  // 2. Fallback: UI-TARS `start_box='(x,y)'` or `<point>x y</point>` or `(x, y)` tuple.
  const startBoxMatch =
    /start_box\s*=\s*['"]?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?))?\s*\)['"]?/i.exec(
      cleaned,
    );
  if (startBoxMatch) {
    const x1 = Number(startBoxMatch[1]);
    const y1 = Number(startBoxMatch[2]);
    const x2 = startBoxMatch[3] !== undefined ? Number(startBoxMatch[3]) : undefined;
    const y2 = startBoxMatch[4] !== undefined ? Number(startBoxMatch[4]) : undefined;
    const cx = x2 !== undefined ? (x1 + x2) / 2 : x1;
    const cy = y2 !== undefined ? (y1 + y2) / 2 : y1;
    const space = detectCoordSpace(cx, cy, undefined, profile, imageWidth, imageHeight);
    const pt = convertToPixels(cx, cy, space, imageWidth, imageHeight);
    if (!pt) {
      return { found: false, reason: "predicted start_box out of image bounds" };
    }
    const bboxPixels =
      x2 !== undefined && y2 !== undefined
        ? convertBboxToPixels([x1, y1, x2, y2], space, imageWidth, imageHeight)
        : undefined;
    return {
      found: true,
      pixelX: pt.x,
      pixelY: pt.y,
      ...(bboxPixels ? { bboxPixels } : {}),
      confidence: 0.78,
      rawCoordSpace: space,
    };
  }

  const pointTagMatch =
    /<point>\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*<\/point>/i.exec(cleaned) ??
    /\[\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\]/.exec(cleaned) ??
    /\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)/.exec(cleaned);
  if (pointTagMatch) {
    const rx = Number(pointTagMatch[1]);
    const ry = Number(pointTagMatch[2]);
    const space = detectCoordSpace(rx, ry, undefined, profile, imageWidth, imageHeight);
    const pt = convertToPixels(rx, ry, space, imageWidth, imageHeight);
    if (!pt) {
      return { found: false, reason: "predicted tuple out of image bounds" };
    }
    return {
      found: true,
      pixelX: pt.x,
      pixelY: pt.y,
      confidence: 0.72,
      rawCoordSpace: space,
    };
  }

  return { found: false, reason: "could not parse grounding coordinates from model output" };
}

/**
 * Computes a clamped global-point crop rectangle centered on `centerPoint` inside `displayPoints`
 * for a 2nd-pass high-resolution Retina crop refinement.
 */
export function computeRefineCropRect(
  centerPoint: HaloPoint,
  displayPoints: HaloRect,
  cropSizePoints = 360,
): HaloRect {
  const w = Math.min(displayPoints.w, Math.max(120, cropSizePoints));
  const h = Math.min(displayPoints.h, Math.max(120, cropSizePoints));
  const maxX = displayPoints.x + Math.max(0, displayPoints.w - w);
  const maxY = displayPoints.y + Math.max(0, displayPoints.h - h);
  const x = Math.max(displayPoints.x, Math.min(maxX, Math.round(centerPoint.x - w / 2)));
  const y = Math.max(displayPoints.y, Math.min(maxY, Math.round(centerPoint.y - h / 2)));
  return { x, y, w: Math.round(w), h: Math.round(h) };
}
