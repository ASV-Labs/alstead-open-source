/**
 * Interactive-Only AX Filtering and zero-dependency Set-of-Mark (SoM) visual overlay
 * for HALO desktop automation.
 *
 * Compresses verbose macOS Accessibility trees down to compact, deduplicated,
 * interactive controls (saving context tokens for 32K local Ollama models) and
 * renders crisp numbered `[markId]` bounding-box overlays directly onto PNG
 * screenshots without external image libraries.
 *
 * @module halo/SetOfMark
 */
import type { HaloPoint, HaloRect } from "@alstead/contracts";

import { CREDENTIAL_ROLES, normalizeRole } from "./HaloGuard.ts";
import type { AxNodeInfo } from "./NativeHandsProcess.ts";
import { decodePng, encodePng, type DecodedPixels } from "./PixelVerify.ts";
import { blendPixel, drawDigits, type ScreenMapping } from "./Screen.ts";

export interface SetOfMarkEntry {
  readonly markId: number;
  readonly nodeIndex: number;
  readonly role: string;
  readonly label: string;
  readonly frame: HaloRect;
  readonly center: HaloPoint;
  readonly pressable: boolean;
}

export interface FilterInteractiveAxOptions {
  /** Captured display rect in macOS global points; drops controls outside it. */
  readonly displayPoints?: HaloRect | undefined;
  /** Maximum number of controls to retain (default 120). */
  readonly maxControls?: number | undefined;
  /** Euclidean center radius in macOS points for deduplicating overlapping controls (default 3). */
  readonly dedupeRadiusPt?: number | undefined;
  /** Maximum retained label length per entry (default 60). */
  readonly maxLabelLength?: number | undefined;
}

export interface FilterInteractiveAxStats {
  readonly rawCount: number;
  readonly keptCount: number;
  readonly droppedContainers: number;
  readonly droppedInvalidBounds: number;
  readonly droppedOutOfDisplay: number;
  readonly droppedDuplicates: number;
  readonly truncatedCount: number;
}

export interface FilterInteractiveAxResult {
  readonly entries: ReadonlyArray<SetOfMarkEntry>;
  readonly stats: FilterInteractiveAxStats;
}

export interface FormatCompactAxLegendOptions {
  /** Maximum rendered label length per line (default 48). */
  readonly maxLabelLength?: number | undefined;
}

export interface DrawSetOfMarkOverlayOptions {
  /** Bounding box stroke width in pixels (1..3, default 2 on normal screenshots, 1 on small ones). */
  readonly borderWidth?: number | undefined;
  /** Integer bitmap digit scale (1..3, default 2 on >=480x320 images, 1 on smaller ones). */
  readonly fontScale?: number | undefined;
  /** Optional cap on number of marks drawn onto the PNG. */
  readonly maxMarks?: number | undefined;
  /** Optional top inset in pixels to avoid colliding with a top coordinate ruler strip (default 0). */
  readonly topInsetPx?: number | undefined;
  /** Optional left inset in pixels to avoid colliding with a left coordinate ruler strip (default 0). */
  readonly leftInsetPx?: number | undefined;
}

export interface BrowserDomSomElement {
  readonly tag: string;
  readonly role?: string | undefined;
  readonly type?: string | undefined;
  readonly label?: string | undefined;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface BrowserDomSomSnapshot {
  readonly screenX: number;
  readonly screenY: number;
  readonly outerWidth: number;
  readonly outerHeight: number;
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly elements: ReadonlyArray<BrowserDomSomElement>;
}

export interface MergeBrowserDomOptions {
  /** Captured display rect in macOS global points; drops DOM controls outside it. */
  readonly displayPoints?: HaloRect | undefined;
  /** Frontmost browser window bounds in macOS global points; clamps and drops out-of-window DOM rects fail-safe. */
  readonly windowBounds?: HaloRect | undefined;
  /** Maximum total controls (AX + DOM) to retain (default 120). */
  readonly maxControls?: number | undefined;
  /** Euclidean center radius in macOS points for deduplicating DOM targets against existing AX entries (default 10). */
  readonly dedupeRadiusPt?: number | undefined;
  /** Euclidean center radius in macOS points for deduplicating DOM targets against each other (default 3). */
  readonly domDedupeRadiusPt?: number | undefined;
  /** Maximum retained label length per DOM entry (default 60). */
  readonly maxLabelLength?: number | undefined;
}

const DEFAULT_MAX_CONTROLS = 120;
const DEFAULT_DEDUPE_RADIUS_PT = 3;
const DEFAULT_DOM_AX_DEDUPE_RADIUS_PT = 10;
const DEFAULT_FILTER_LABEL_LENGTH = 60;
const DEFAULT_LEGEND_LABEL_LENGTH = 48;

/**
 * Self-contained browser JS expression for Set-of-Mark DOM fusion.
 *
 * Uses `VISIBLE_DOM_FILTER_JS`-equivalent visibility checks (rejecting hidden,
 * `aria-hidden`, zero-opacity, `.sr-only` / 1px clipped boxes, `clip`, `clip-path`,
 * negative `text-indent`, transparent/sub-1px text, and off-viewport elements),
 * queries visible interactive controls, NEVER reads `.value` from password or
 * secret fields, caps results at 80 elements, and returns a JSON-serialized
 * `BrowserDomSomSnapshot`.
 */
export const BROWSER_DOM_SOM_QUERY_JS =
  `(() => {` +
  `const __haloVisible=(el)=>{if(!el||el.nodeType!==1)return false;let cur=el;while(cur&&cur.nodeType===1){if(cur.hidden||cur.getAttribute('aria-hidden')==='true')return false;const cs=getComputedStyle(cur);if(!cs||cs.display==='none'||cs.visibility==='hidden'||cs.visibility==='collapse')return false;const op=parseFloat(cs.opacity);if(!Number.isNaN(op)&&op<=0.01)return false;const clip=(cs.clip||'').replace(/\\s+/g,'');if(/^rect\\(0(?:px)?,0(?:px)?,0(?:px)?,0(?:px)?\\)$/i.test(clip)||/^rect\\(0(?:px)?0(?:px)?0(?:px)?0(?:px)?\\)$/i.test(clip))return false;const cp=(cs.clipPath||'').toLowerCase();if(/inset\\(\\s*(?:50|[5-9]\\d|\\d{3,})%/.test(cp)||/circle\\(\\s*0(?:px|%)?/.test(cp)||/polygon\\(\\s*0\\s+0/.test(cp))return false;const ti=parseFloat(cs.textIndent);if(!Number.isNaN(ti)&&ti<=-999)return false;if(cur===el){const fs=parseFloat(cs.fontSize);if(!Number.isNaN(fs)&&fs<1)return false;const col=(cs.color||'').replace(/\\s+/g,'').toLowerCase();if(col==='transparent'||/^rgba\\(\\d+,\\d+,\\d+,0(?:\\.0+)?\\)$/.test(col))return false;}if((cs.overflow==='hidden'||cs.overflow==='clip'||cs.overflowX==='hidden'||cs.overflowY==='hidden')&&(cur.clientWidth<=1||cur.clientHeight<=1))return false;cur=cur.parentElement;}const rect=el.getBoundingClientRect();if(!rect||rect.width<=1||rect.height<=1)return false;if(rect.right<=0||rect.bottom<=0)return false;const vw=window.innerWidth||(document.documentElement&&document.documentElement.clientWidth)||0;const vh=window.innerHeight||(document.documentElement&&document.documentElement.clientHeight)||0;if(vw>0&&rect.left>=vw)return false;if(vh>0&&rect.top>=vh)return false;return true;};` +
  `const __secretRe=/password|passcode|passphrase|secret|token|api[-_\\s]?key|one-time-code|\\botp\\b|\\bpin\\b|\\bcvv\\b|\\bcvc\\b|cc-csc|cc-number|\\bssn\\b/i;` +
  `const __num=(v)=>(typeof v==='number'&&Number.isFinite(v)?v:0);` +
  `const __r1=(v)=>Math.round(v*10)/10;` +
  `const __clean=(s)=>(typeof s==='string'?s.replace(/\\s+/g,' ').trim().slice(0,80):'');` +
  `const nodes=document.querySelectorAll('a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="textbox"], [role="combobox"], [contenteditable="true"]');` +
  `const elements=[];` +
  `for(let i=0;i<nodes.length&&elements.length<80;i++){` +
  `const el=nodes[i];` +
  `if(!__haloVisible(el))continue;` +
  `const rect=el.getBoundingClientRect();` +
  `const tag=(el.tagName||'').toLowerCase();` +
  `const role=(el.getAttribute('role')||'').trim().toLowerCase();` +
  `const type=tag==='input'?String(el.getAttribute('type')||el.type||'text').trim().toLowerCase():'';` +
  `const ariaLabel=__clean(el.getAttribute('aria-label')||'');` +
  `const placeholder=__clean(el.getAttribute('placeholder')||'');` +
  `const title=__clean(el.getAttribute('title')||'');` +
  `const ac=(el.getAttribute('autocomplete')||'').toLowerCase();` +
  `const hint=(el.getAttribute('name')||'')+' '+(el.id||'')+' '+ariaLabel+' '+placeholder+' '+title;` +
  `const isEditable=tag==='input'||tag==='textarea'||el.getAttribute('contenteditable')==='true';` +
  `const isSecret=type==='password'||role==='password'||role==='passwordbox'||role==='password text'||role==='password field'||(isEditable&&__secretRe.test(ac+' '+role+' '+hint));` +
  `let label='';` +
  `if(isSecret){label=ariaLabel||placeholder||title;}` +
  `else if(tag==='input'){label=(type==='submit'||type==='button'||type==='reset')?(ariaLabel||__clean(el.value||'')||title):(ariaLabel||placeholder||title||__clean(el.value||''));}` +
  `else if(tag==='textarea'){label=ariaLabel||placeholder||title||__clean(el.value||'');}` +
  `else if(tag==='select'){const selOpt=el.selectedOptions&&el.selectedOptions[0]?el.selectedOptions[0].textContent:'';label=ariaLabel||title||__clean(selOpt||'');}` +
  `else{label=ariaLabel||__clean(el.innerText||el.textContent||'')||title;}` +
  `elements.push({tag,role,type,label,x:__r1(rect.left),y:__r1(rect.top),w:__r1(rect.width),h:__r1(rect.height)});` +
  `}` +
  `const screenX=typeof window.screenX==='number'&&Number.isFinite(window.screenX)?window.screenX:__num(window.screenLeft);` +
  `const screenY=typeof window.screenY==='number'&&Number.isFinite(window.screenY)?window.screenY:__num(window.screenTop);` +
  `const innerWidth=__num(window.innerWidth||(document.documentElement&&document.documentElement.clientWidth));` +
  `const innerHeight=__num(window.innerHeight||(document.documentElement&&document.documentElement.clientHeight));` +
  `return JSON.stringify({screenX,screenY,outerWidth:__num(window.outerWidth),outerHeight:__num(window.outerHeight),innerWidth,innerHeight,elements});` +
  `})()`;

// Container clickable-rescue bounds (in macOS points): small enough to be a custom
// clickable chip/card/button, rejecting whole sidebars, panes, and web views.
const CONTAINER_MIN_DIM_PT = 6;
const CONTAINER_MAX_WIDTH_PT = 400;
const CONTAINER_MAX_HEIGHT_PT = 120;
const CONTAINER_MAX_AREA_PT = 36_000;

const RAW_LAYOUT_CONTAINER_ROLES: ReadonlySet<string> = new Set([
  "axgroup",
  "axscrollarea",
  "axsplitgroup",
  "axlayoutarea",
  "axunknown",
  "axwebarea",
  "axsheet",
  "axdrawer",
  "axwindow",
  "axapplication",
  "axsplitter",
  "axgrowarea",
  "axscrollbar",
  "axtoolbar",
  "axmenubar",
  "axtabgroup",
  "axlist",
  "axoutline",
  "axtable",
  "axcolumn",
  "axpopover",
  "axmatte",
  "axruler",
  "axrulermarker",
]);

const NORMALIZED_LAYOUT_CONTAINER_ROLES: ReadonlySet<string> = new Set([
  "",
  "group",
  "grouping",
  "scroll pane",
  "split pane",
  "layout area",
  "unknown",
  "document web",
  "document",
  "document frame",
  "dialog",
  "drawer",
  "window",
  "frame",
  "application",
  "pane",
  "panel",
  "filler",
  "section",
  "viewport",
  "layered pane",
  "root pane",
  "canvas",
  "separator",
  "tool bar",
  "menu bar",
  "page tab list",
  "list",
  "list box",
  "tree",
  "tree table",
  "table",
  "form",
  "article",
  "landmark",
  "status bar",
]);

const RAW_STATIC_ROLES: ReadonlySet<string> = new Set([
  "axstatictext",
  "axheading",
  "aximage",
  "axbusyindicator",
  "axprogressindicator",
  "axrelevanceindicator",
]);

const NORMALIZED_STATIC_ROLES: ReadonlySet<string> = new Set([
  "label",
  "static",
  "heading",
  "paragraph",
  "image",
  "aximage",
  "axbusyindicator",
  "axprogressindicator",
  "axrelevanceindicator",
]);

const PRIMARY_INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button",
  "push button",
  "toggle button",
  "push button menu",
  "link",
  "text",
  "text area",
  "entry",
  "text box",
  "password text",
  "password",
  "password field",
  "passwordbox",
  "combo box",
  "check box",
  "radio button",
  "switch",
  "menu item",
  "check menu item",
  "radio menu item",
  "page tab",
  "slider",
  "spin button",
  "disclosure triangle",
  "axdisclosuretriangle",
  "axsegmentedcontrol",
  "axcolorwell",
  "axdatefield",
  "axdockitem",
]);

const SECONDARY_INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "menu",
  "list item",
  "tree item",
  "table cell",
  "icon",
  "desktop icon",
]);

const HAS_ALPHANUMERIC = /[\p{L}\p{N}]/u;

function cleanLabel(raw: string, maxLen: number): string {
  const collapsed = raw
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length === 0) return "";
  if (maxLen <= 0) return "";
  if (collapsed.length <= maxLen) return collapsed;
  return maxLen === 1 ? "…" : `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

function extractNodeLabel(node: AxNodeInfo, role: string, maxLen: number): string {
  const candidates = CREDENTIAL_ROLES.has(role)
    ? [node.title, node.description]
    : [node.title, node.description, node.value];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const cleaned = cleanLabel(candidate, maxLen);
    if (cleaned.length > 0) return cleaned;
  }
  return "";
}

function isMeaningfulLabel(label: string): boolean {
  return label.length > 0 && HAS_ALPHANUMERIC.test(label);
}

function isSmallClickableBounds(w: number, h: number): boolean {
  return (
    w >= CONTAINER_MIN_DIM_PT &&
    h >= CONTAINER_MIN_DIM_PT &&
    w <= CONTAINER_MAX_WIDTH_PT &&
    h <= CONTAINER_MAX_HEIGHT_PT &&
    w * h <= CONTAINER_MAX_AREA_PT
  );
}

function hasValidBounds(node: AxNodeInfo): node is AxNodeInfo & {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
} {
  return (
    typeof node.x === "number" &&
    Number.isFinite(node.x) &&
    typeof node.y === "number" &&
    Number.isFinite(node.y) &&
    typeof node.w === "number" &&
    Number.isFinite(node.w) &&
    node.w > 0 &&
    typeof node.h === "number" &&
    Number.isFinite(node.h) &&
    node.h > 0
  );
}

function isWithinDisplay(frame: HaloRect, center: HaloPoint, display: HaloRect): boolean {
  const dx0 = display.x;
  const dy0 = display.y;
  const dx1 = display.x + display.w;
  const dy1 = display.y + display.h;
  const intersects =
    frame.x + frame.w > dx0 && frame.x < dx1 && frame.y + frame.h > dy0 && frame.y < dy1;
  if (!intersects) return false;
  return center.x >= dx0 && center.x <= dx1 && center.y >= dy0 && center.y <= dy1;
}

function roleTierScore(role: string, isContainer: boolean): number {
  if (PRIMARY_INTERACTIVE_ROLES.has(role)) return 40;
  if (SECONDARY_INTERACTIVE_ROLES.has(role)) return 28;
  if (isContainer) return 4;
  return 14;
}

interface CandidateControl {
  readonly nodeIndex: number;
  readonly depth: number;
  readonly role: string;
  readonly label: string;
  readonly frame: HaloRect;
  readonly center: HaloPoint;
  readonly pressable: boolean;
  readonly area: number;
  readonly priority: number;
}

/**
 * Filter a raw macOS Accessibility tree down to deduplicated, interactive-only
 * Set-of-Mark controls, prioritizing pressable and meaningfully labeled nodes.
 */
export function filterInteractiveAxNodes(
  nodes: ReadonlyArray<AxNodeInfo>,
  options: FilterInteractiveAxOptions = {},
): FilterInteractiveAxResult {
  const rawCount = nodes.length;
  const maxControls =
    options.maxControls === undefined
      ? DEFAULT_MAX_CONTROLS
      : Math.max(0, Math.floor(options.maxControls));
  const dedupeRadiusPt =
    options.dedupeRadiusPt === undefined
      ? DEFAULT_DEDUPE_RADIUS_PT
      : Math.max(0, options.dedupeRadiusPt);
  const maxLabelLength =
    options.maxLabelLength === undefined
      ? DEFAULT_FILTER_LABEL_LENGTH
      : Math.max(1, Math.floor(options.maxLabelLength));

  const display =
    options.displayPoints &&
    Number.isFinite(options.displayPoints.x) &&
    Number.isFinite(options.displayPoints.y) &&
    Number.isFinite(options.displayPoints.w) &&
    Number.isFinite(options.displayPoints.h) &&
    options.displayPoints.w > 0 &&
    options.displayPoints.h > 0
      ? options.displayPoints
      : undefined;

  let droppedContainers = 0;
  let droppedInvalidBounds = 0;
  let droppedOutOfDisplay = 0;
  const candidates: CandidateControl[] = [];

  for (const node of nodes) {
    if (!hasValidBounds(node)) {
      droppedInvalidBounds += 1;
      continue;
    }

    const frame: HaloRect = { x: node.x, y: node.y, w: node.w, h: node.h };
    const center: HaloPoint = { x: node.x + node.w / 2, y: node.y + node.h / 2 };

    if (display && !isWithinDisplay(frame, center, display)) {
      droppedOutOfDisplay += 1;
      continue;
    }

    const rawRole = node.role.trim().toLowerCase();
    const role = normalizeRole(node.role, node.subrole);
    const pressable = node.pressable === true;
    const label = extractNodeLabel(node, role, maxLabelLength);
    const meaningfulLabel = isMeaningfulLabel(label);

    const isKnownInteractive =
      PRIMARY_INTERACTIVE_ROLES.has(role) || SECONDARY_INTERACTIVE_ROLES.has(role);

    const isLayoutContainer =
      !isKnownInteractive &&
      (RAW_LAYOUT_CONTAINER_ROLES.has(rawRole) || NORMALIZED_LAYOUT_CONTAINER_ROLES.has(role));

    if (isLayoutContainer) {
      if (!pressable && !(meaningfulLabel && isSmallClickableBounds(frame.w, frame.h))) {
        droppedContainers += 1;
        continue;
      }
    } else if (
      !isKnownInteractive &&
      (RAW_STATIC_ROLES.has(rawRole) || NORMALIZED_STATIC_ROLES.has(role)) &&
      !pressable
    ) {
      continue;
    }

    const labelScore = meaningfulLabel ? 20 : label.length > 0 ? 12 : 0;
    const priority = roleTierScore(role, isLayoutContainer) + (pressable ? 25 : 0) + labelScore;

    candidates.push({
      nodeIndex: node.i,
      depth: typeof node.depth === "number" && Number.isFinite(node.depth) ? node.depth : 0,
      role,
      label,
      frame,
      center,
      pressable,
      area: frame.w * frame.h,
      priority,
    });
  }

  // Sort highest-priority / most-specific controls first so coincident deduplication
  // and maxControls capping deterministically retain the best interactive target.
  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.area !== b.area) return a.area - b.area;
    if (b.depth !== a.depth) return b.depth - a.depth;
    return a.nodeIndex - b.nodeIndex;
  });

  // Spatial-grid deduplication for coincident centers within `dedupeRadiusPt`.
  let droppedDuplicates = 0;
  const deduped: CandidateControl[] = [];

  if (dedupeRadiusPt > 0) {
    const cellSize = Math.max(1, dedupeRadiusPt);
    const radiusSq = dedupeRadiusPt * dedupeRadiusPt;
    const grid = new Map<string, CandidateControl[]>();

    for (const candidate of candidates) {
      const gx = Math.floor(candidate.center.x / cellSize);
      const gy = Math.floor(candidate.center.y / cellSize);
      let duplicate = false;

      outer: for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const bucket = grid.get(`${gx + dx},${gy + dy}`);
          if (!bucket) continue;
          for (const existing of bucket) {
            const distX = candidate.center.x - existing.center.x;
            const distY = candidate.center.y - existing.center.y;
            if (distX * distX + distY * distY <= radiusSq) {
              duplicate = true;
              break outer;
            }
          }
        }
      }

      if (duplicate) {
        droppedDuplicates += 1;
        continue;
      }

      deduped.push(candidate);
      const key = `${gx},${gy}`;
      const bucket = grid.get(key);
      if (bucket) {
        bucket.push(candidate);
      } else {
        grid.set(key, [candidate]);
      }
    }
  } else {
    deduped.push(...candidates);
  }

  const capped = deduped.slice(0, maxControls);
  const truncatedCount = deduped.length - capped.length;

  // Assign stable mark IDs in visual reading order (top-to-bottom visual rows within 12pt,
  // left-to-right within each row — avoiding quantization seam artifacts at band boundaries).
  capped.sort((a, b) => {
    if (a.center.y !== b.center.y) return a.center.y - b.center.y;
    if (a.center.x !== b.center.x) return a.center.x - b.center.x;
    return a.nodeIndex - b.nodeIndex;
  });

  const ordered: CandidateControl[] = [];
  let rowStart = 0;
  while (rowStart < capped.length) {
    const anchorY = capped[rowStart]!.center.y;
    let rowEnd = rowStart + 1;
    while (rowEnd < capped.length && capped[rowEnd]!.center.y - anchorY <= 12) {
      rowEnd += 1;
    }
    const row = capped.slice(rowStart, rowEnd);
    row.sort((a, b) => {
      if (a.center.x !== b.center.x) return a.center.x - b.center.x;
      if (a.center.y !== b.center.y) return a.center.y - b.center.y;
      return a.nodeIndex - b.nodeIndex;
    });
    ordered.push(...row);
    rowStart = rowEnd;
  }

  const entries: SetOfMarkEntry[] = ordered.map((c, idx) => ({
    markId: idx + 1,
    nodeIndex: c.nodeIndex,
    role: c.role,
    label: c.label,
    frame: c.frame,
    center: c.center,
    pressable: c.pressable,
  }));

  return {
    entries,
    stats: {
      rawCount,
      keptCount: entries.length,
      droppedContainers,
      droppedInvalidBounds,
      droppedOutOfDisplay,
      droppedDuplicates,
      truncatedCount,
    },
  };
}

const ARIA_ROLE_MAP: Readonly<Record<string, string>> = {
  button: "button",
  link: "link",
  tab: "page tab",
  menuitem: "menu item",
  menuitemcheckbox: "menu item",
  menuitemradio: "menu item",
  checkbox: "check box",
  radio: "radio button",
  switch: "switch",
  textbox: "text",
  searchbox: "text",
  combobox: "combo box",
  listbox: "combo box",
  slider: "slider",
  spinbutton: "spin button",
  option: "list item",
  treeitem: "tree item",
};

function toValidRect(rect: HaloRect | undefined): HaloRect | undefined {
  if (
    rect &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.w) &&
    Number.isFinite(rect.h) &&
    rect.w > 0 &&
    rect.h > 0
  ) {
    return rect;
  }
  return undefined;
}

function intersectRects(a: HaloRect, b: HaloRect): HaloRect | undefined {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return undefined;
  return { x: x0, y: y0, w, h };
}

function normalizeDomRole(el: BrowserDomSomElement): {
  readonly role: string;
  readonly isCredential: boolean;
} {
  const tag = (el.tag ?? "").trim().toLowerCase();
  const rawRole = (el.role ?? "").trim().toLowerCase();
  const type = (el.type ?? "").trim().toLowerCase();
  const normalizedAria = rawRole.length > 0 ? normalizeRole(rawRole) : "";

  if (
    type === "password" ||
    CREDENTIAL_ROLES.has(rawRole) ||
    CREDENTIAL_ROLES.has(normalizedAria)
  ) {
    return { role: "password text", isCredential: true };
  }

  if (rawRole.length > 0) {
    return {
      role: ARIA_ROLE_MAP[rawRole] ?? normalizedAria,
      isCredential: false,
    };
  }

  if (tag === "a") return { role: "link", isCredential: false };
  if (tag === "button") return { role: "button", isCredential: false };
  if (tag === "textarea") return { role: "text area", isCredential: false };
  if (tag === "select") return { role: "combo box", isCredential: false };
  if (tag === "input") {
    if (type === "submit" || type === "button" || type === "reset" || type === "image") {
      return { role: "button", isCredential: false };
    }
    if (type === "checkbox") return { role: "check box", isCredential: false };
    if (type === "radio") return { role: "radio button", isCredential: false };
    if (type === "range") return { role: "slider", isCredential: false };
    if (type === "number") return { role: "spin button", isCredential: false };
    return { role: "text", isCredential: false };
  }

  return { role: "text", isCredential: false };
}

interface DomCandidateControl {
  readonly domIndex: number;
  readonly role: string;
  readonly label: string;
  readonly frame: HaloRect;
  readonly center: HaloPoint;
  readonly area: number;
  readonly priority: number;
}

/**
 * Fuse visible interactive browser DOM controls into an existing AX-derived
 * Set-of-Mark list.
 *
 * Maps viewport-relative DOM rects into macOS global points using
 * `domSnapshot.screenX`, `domSnapshot.screenY`, and
 * `chromeTop = Math.max(0, domSnapshot.outerHeight - domSnapshot.innerHeight)`,
 * clamps/drops out-of-window or bogus rects fail-safe, never leaks password/secret
 * input values, deduplicates against AX entries (default 10pt) and other DOM
 * entries (default 3pt), and appends DOM-only entries (`nodeIndex: -1`,
 * `pressable: true`) with sequential `markId`s up to `maxControls` (default 120).
 */
export function mergeBrowserDomIntoSetOfMark(
  axEntries: ReadonlyArray<SetOfMarkEntry>,
  domSnapshot: BrowserDomSomSnapshot | null | undefined,
  options: MergeBrowserDomOptions = {},
): ReadonlyArray<SetOfMarkEntry> {
  const maxControls =
    options.maxControls === undefined
      ? DEFAULT_MAX_CONTROLS
      : Math.max(0, Math.floor(options.maxControls));
  if (maxControls === 0) return [];

  const baseAx = axEntries.length <= maxControls ? [...axEntries] : axEntries.slice(0, maxControls);
  const remainingSlots = maxControls - baseAx.length;
  if (
    remainingSlots <= 0 ||
    !domSnapshot ||
    !Array.isArray(domSnapshot.elements) ||
    domSnapshot.elements.length === 0
  ) {
    return baseAx;
  }

  if (
    !Number.isFinite(domSnapshot.screenX) ||
    !Number.isFinite(domSnapshot.screenY) ||
    !Number.isFinite(domSnapshot.outerHeight) ||
    !Number.isFinite(domSnapshot.innerWidth) ||
    !Number.isFinite(domSnapshot.innerHeight) ||
    domSnapshot.innerWidth <= 0 ||
    domSnapshot.innerHeight <= 0
  ) {
    return baseAx;
  }

  const chromeTop = Math.max(0, domSnapshot.outerHeight - domSnapshot.innerHeight);
  const originX = domSnapshot.screenX;
  const originY = domSnapshot.screenY + chromeTop;
  const viewportRect: HaloRect = {
    x: originX,
    y: originY,
    w: domSnapshot.innerWidth,
    h: domSnapshot.innerHeight,
  };

  let allowedRect: HaloRect | undefined = viewportRect;
  const windowBounds = toValidRect(options.windowBounds);
  if (windowBounds) {
    allowedRect = intersectRects(allowedRect, windowBounds);
    if (!allowedRect) return baseAx;
  }
  const displayPoints = toValidRect(options.displayPoints);
  if (displayPoints) {
    allowedRect = intersectRects(allowedRect, displayPoints);
    if (!allowedRect) return baseAx;
  }

  const axDedupeRadiusPt =
    options.dedupeRadiusPt === undefined
      ? DEFAULT_DOM_AX_DEDUPE_RADIUS_PT
      : Math.max(0, options.dedupeRadiusPt);
  const domDedupeRadiusPt =
    options.domDedupeRadiusPt === undefined
      ? DEFAULT_DEDUPE_RADIUS_PT
      : Math.max(0, options.domDedupeRadiusPt);
  const maxLabelLength =
    options.maxLabelLength === undefined
      ? DEFAULT_FILTER_LABEL_LENGTH
      : Math.max(1, Math.floor(options.maxLabelLength));

  // Build spatial grid over existing AX entries for fast DOM-vs-AX deduplication.
  const axGrid = new Map<string, HaloPoint[]>();
  const axCellSize = Math.max(1, axDedupeRadiusPt);
  const axRadiusSq = axDedupeRadiusPt * axDedupeRadiusPt;
  if (axDedupeRadiusPt > 0 && baseAx.length > 0) {
    for (const entry of baseAx) {
      const gx = Math.floor(entry.center.x / axCellSize);
      const gy = Math.floor(entry.center.y / axCellSize);
      const key = `${gx},${gy}`;
      const bucket = axGrid.get(key);
      if (bucket) {
        bucket.push(entry.center);
      } else {
        axGrid.set(key, [entry.center]);
      }
    }
  }

  const isNearAx = (center: HaloPoint): boolean => {
    if (axDedupeRadiusPt <= 0 || axGrid.size === 0) return false;
    const gx = Math.floor(center.x / axCellSize);
    const gy = Math.floor(center.y / axCellSize);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const bucket = axGrid.get(`${gx + dx},${gy + dy}`);
        if (!bucket) continue;
        for (const pt of bucket) {
          const distX = center.x - pt.x;
          const distY = center.y - pt.y;
          if (distX * distX + distY * distY <= axRadiusSq) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const candidates: DomCandidateControl[] = [];
  for (let i = 0; i < domSnapshot.elements.length; i++) {
    const el = domSnapshot.elements[i]!;
    if (
      typeof el.x !== "number" ||
      !Number.isFinite(el.x) ||
      typeof el.y !== "number" ||
      !Number.isFinite(el.y) ||
      typeof el.w !== "number" ||
      !Number.isFinite(el.w) ||
      el.w <= 0 ||
      typeof el.h !== "number" ||
      !Number.isFinite(el.h) ||
      el.h <= 0
    ) {
      continue;
    }

    const rawFrame: HaloRect = {
      x: originX + el.x,
      y: originY + el.y,
      w: el.w,
      h: el.h,
    };
    const rawCenter: HaloPoint = {
      x: rawFrame.x + rawFrame.w / 2,
      y: rawFrame.y + rawFrame.h / 2,
    };
    if (!isWithinDisplay(rawFrame, rawCenter, allowedRect)) {
      continue;
    }

    const frame = intersectRects(rawFrame, allowedRect);
    if (!frame) continue;
    const center: HaloPoint = {
      x: frame.x + frame.w / 2,
      y: frame.y + frame.h / 2,
    };

    if (isNearAx(center)) {
      continue;
    }

    const { role, isCredential } = normalizeDomRole(el);
    // Defense-in-depth: never expose text from password/credential DOM fields.
    const label = isCredential
      ? ""
      : typeof el.label === "string"
        ? cleanLabel(el.label, maxLabelLength)
        : "";
    const meaningfulLabel = isMeaningfulLabel(label);
    const labelScore = meaningfulLabel ? 20 : label.length > 0 ? 12 : 0;
    const priority = roleTierScore(role, false) + 25 + labelScore;

    candidates.push({
      domIndex: i,
      role,
      label,
      frame,
      center,
      area: frame.w * frame.h,
      priority,
    });
  }

  if (candidates.length === 0) return baseAx;

  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.area !== b.area) return a.area - b.area;
    return a.domIndex - b.domIndex;
  });

  const dedupedDom: DomCandidateControl[] = [];
  if (domDedupeRadiusPt > 0) {
    const cellSize = Math.max(1, domDedupeRadiusPt);
    const radiusSq = domDedupeRadiusPt * domDedupeRadiusPt;
    const domGrid = new Map<string, DomCandidateControl[]>();

    for (const candidate of candidates) {
      const gx = Math.floor(candidate.center.x / cellSize);
      const gy = Math.floor(candidate.center.y / cellSize);
      let duplicate = false;

      outer: for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const bucket = domGrid.get(`${gx + dx},${gy + dy}`);
          if (!bucket) continue;
          for (const existing of bucket) {
            const distX = candidate.center.x - existing.center.x;
            const distY = candidate.center.y - existing.center.y;
            if (distX * distX + distY * distY <= radiusSq) {
              duplicate = true;
              break outer;
            }
          }
        }
      }

      if (duplicate) continue;

      dedupedDom.push(candidate);
      const key = `${gx},${gy}`;
      const bucket = domGrid.get(key);
      if (bucket) {
        bucket.push(candidate);
      } else {
        domGrid.set(key, [candidate]);
      }
    }
  } else {
    dedupedDom.push(...candidates);
  }

  const cappedDom = dedupedDom.slice(0, remainingSlots);
  if (cappedDom.length === 0) return baseAx;

  // Sort appended DOM controls in visual reading order (12pt row bands, left-to-right).
  cappedDom.sort((a, b) => {
    if (a.center.y !== b.center.y) return a.center.y - b.center.y;
    if (a.center.x !== b.center.x) return a.center.x - b.center.x;
    return a.domIndex - b.domIndex;
  });

  const orderedDom: DomCandidateControl[] = [];
  let rowStart = 0;
  while (rowStart < cappedDom.length) {
    const anchorY = cappedDom[rowStart]!.center.y;
    let rowEnd = rowStart + 1;
    while (rowEnd < cappedDom.length && cappedDom[rowEnd]!.center.y - anchorY <= 12) {
      rowEnd += 1;
    }
    const row = cappedDom.slice(rowStart, rowEnd);
    row.sort((a, b) => {
      if (a.center.x !== b.center.x) return a.center.x - b.center.x;
      if (a.center.y !== b.center.y) return a.center.y - b.center.y;
      return a.domIndex - b.domIndex;
    });
    orderedDom.push(...row);
    rowStart = rowEnd;
  }

  const nextMarkId = baseAx.reduce((max, e) => Math.max(max, e.markId), 0) + 1;
  const domEntries: SetOfMarkEntry[] = orderedDom.map((c, idx) => ({
    markId: nextMarkId + idx,
    nodeIndex: -1,
    role: c.role,
    label: c.label,
    frame: c.frame,
    center: c.center,
    pressable: true,
  }));

  return [...baseAx, ...domEntries];
}

/**
 * Format filtered Set-of-Mark entries into ultra-compact single-line LLM legend
 * entries (`[1] button "Reply" [1240,812]`) to minimize context token consumption.
 */
export function formatCompactAxLegend(
  entries: ReadonlyArray<SetOfMarkEntry>,
  options: FormatCompactAxLegendOptions = {},
): string {
  if (entries.length === 0) return "";
  const maxLabelLength =
    options.maxLabelLength === undefined
      ? DEFAULT_LEGEND_LABEL_LENGTH
      : Math.max(1, Math.floor(options.maxLabelLength));

  const lines: string[] = [];
  for (const entry of entries) {
    const safeLabel = cleanLabel(entry.label.replace(/"/g, "'"), maxLabelLength);
    const labelPart = safeLabel.length > 0 ? ` "${safeLabel}"` : "";
    const cx = Math.round(entry.center.x);
    const cy = Math.round(entry.center.y);
    lines.push(`[${entry.markId}] ${entry.role}${labelPart} [${cx},${cy}]`);
  }
  return lines.join("\n");
}

// ── Zero-Dependency PNG Set-of-Mark Overlay ──────────────────────────────────

type RgbColor = readonly [number, number, number];

const COLOR_BUTTON: RgbColor = [220, 38, 38]; // Vivid crimson
const COLOR_TEXT: RgbColor = [37, 99, 235]; // Vivid blue
const COLOR_LINK: RgbColor = [147, 51, 234]; // Vivid purple
const COLOR_TOGGLE: RgbColor = [5, 150, 105]; // Vivid emerald
const COLOR_ITEM: RgbColor = [217, 119, 6]; // Deep amber
const COLOR_PILL_BORDER: RgbColor = [15, 23, 42]; // Slate dark border

function accentColorForRole(role: string): RgbColor {
  if (
    role === "text" ||
    role === "text area" ||
    role === "entry" ||
    role === "text box" ||
    role === "password text" ||
    role === "combo box"
  ) {
    return COLOR_TEXT;
  }
  if (role === "link") {
    return COLOR_LINK;
  }
  if (
    role === "check box" ||
    role === "radio button" ||
    role === "switch" ||
    role === "toggle button" ||
    role === "slider" ||
    role === "spin button"
  ) {
    return COLOR_TOGGLE;
  }
  if (
    role === "page tab" ||
    role === "menu item" ||
    role === "menu" ||
    role === "list item" ||
    role === "tree item" ||
    role === "table cell"
  ) {
    return COLOR_ITEM;
  }
  return COLOR_BUTTON;
}

interface PixelRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface MappedMark {
  readonly markId: number;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly color: RgbColor;
}

function rectOverlapArea(a: PixelRect, b: PixelRect): number {
  const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  if (ox <= 0) return 0;
  const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return ox * oy;
}

function drawBoxOutline(
  img: DecodedPixels,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  borderWidth: number,
  color: RgbColor,
): void {
  const [r, g, b] = color;
  const alpha = 0.92;
  const maxThickX = Math.max(1, Math.min(borderWidth, Math.floor((x1 - x0) / 2) + 1));
  const maxThickY = Math.max(1, Math.min(borderWidth, Math.floor((y1 - y0) / 2) + 1));

  // Horizontal edges (top & bottom).
  for (let t = 0; t < maxThickY; t++) {
    const topY = y0 + t;
    const botY = y1 - t;
    for (let x = x0; x <= x1; x++) {
      blendPixel(img, x, topY, r, g, b, alpha);
      if (botY !== topY) {
        blendPixel(img, x, botY, r, g, b, alpha);
      }
    }
  }

  // Vertical edges (left & right), inset past horizontal strokes to avoid double-blended corners.
  const innerY0 = y0 + maxThickY;
  const innerY1 = y1 - maxThickY;
  if (innerY0 <= innerY1) {
    for (let t = 0; t < maxThickX; t++) {
      const leftX = x0 + t;
      const rightX = x1 - t;
      for (let y = innerY0; y <= innerY1; y++) {
        blendPixel(img, leftX, y, r, g, b, alpha);
        if (rightX !== leftX) {
          blendPixel(img, rightX, y, r, g, b, alpha);
        }
      }
    }
  }
}

function choosePillRect(
  mark: MappedMark,
  pillW: number,
  pillH: number,
  imgWidth: number,
  imgHeight: number,
  minX: number,
  minY: number,
  placedPills: ReadonlyArray<PixelRect>,
): PixelRect {
  const safeMinX = imgWidth >= pillW ? Math.min(minX, Math.max(0, imgWidth - pillW)) : 0;
  const safeMinY = imgHeight >= pillH ? Math.min(minY, Math.max(0, imgHeight - pillH)) : 0;
  const maxX = Math.max(safeMinX, imgWidth - pillW);
  const maxY = Math.max(safeMinY, imgHeight - pillH);

  const clampCandidate = (rawX: number, rawY: number): PixelRect => ({
    x: Math.max(safeMinX, Math.min(maxX, Math.round(rawX))),
    y: Math.max(safeMinY, Math.min(maxY, Math.round(rawY))),
    w: Math.min(pillW, imgWidth),
    h: Math.min(pillH, imgHeight),
  });

  const rawCandidates: ReadonlyArray<readonly [number, number]> = [
    [mark.x0, mark.y0 - pillH], // top-left above box
    [mark.x0, mark.y0], // top-left inside box
    [mark.x1 - pillW + 1, mark.y0 - pillH], // top-right above box
    [mark.x0, mark.y1 + 1], // bottom-left below box
    [mark.x1 - pillW + 1, mark.y0], // top-right inside box
    [mark.x1 - pillW + 1, mark.y1 + 1], // bottom-right below box
    [mark.x0 - pillW, mark.y0], // left of box
    [mark.x1 + 1, mark.y0], // right of box
    [mark.x0 + pillW + 1, mark.y0 - pillH], // shifted right above box
    [mark.x0, mark.y0 - pillH * 2 - 1], // stacked above box
  ];

  const seen = new Set<string>();
  let bestRect: PixelRect | undefined;
  let bestOverlap = Number.POSITIVE_INFINITY;

  for (const [cx, cy] of rawCandidates) {
    const candidate = clampCandidate(cx, cy);
    const key = `${candidate.x},${candidate.y}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let overlap = 0;
    for (const placed of placedPills) {
      overlap += rectOverlapArea(candidate, placed);
      if (overlap >= bestOverlap) break;
    }

    if (overlap === 0) {
      return candidate;
    }
    if (overlap < bestOverlap) {
      bestOverlap = overlap;
      bestRect = candidate;
    }
  }

  return bestRect ?? clampCandidate(mark.x0, mark.y0);
}

function drawTagPill(
  img: DecodedPixels,
  rect: PixelRect,
  text: string,
  color: RgbColor,
  padX: number,
  padY: number,
  fontScale: number,
): void {
  const [r, g, b] = color;
  const [br, bg, bb] = COLOR_PILL_BORDER;
  const xEnd = rect.x + rect.w - 1;
  const yEnd = rect.y + rect.h - 1;

  for (let y = rect.y; y <= yEnd; y++) {
    const isBorderY = y === rect.y || y === yEnd;
    for (let x = rect.x; x <= xEnd; x++) {
      const isBorder = isBorderY || x === rect.x || x === xEnd;
      if (isBorder) {
        blendPixel(img, x, y, br, bg, bb, 0.95);
      } else {
        blendPixel(img, x, y, r, g, b, 0.95);
      }
    }
  }

  drawDigits(img, text, rect.x + padX, rect.y + padY, 255, 255, 255, fontScale);
}

/**
 * Draw high-contrast bounding boxes and crisp numbered `[markId]` tag pills for
 * Set-of-Mark entries directly onto a base64-encoded PNG screenshot.
 *
 * Fail-safe: returns the original `pngBase64` unchanged if decoding fails,
 * `entries` is empty, `screenMapping.scale` is invalid, or no entries intersect the image.
 */
export function drawSetOfMarkOverlay(
  pngBase64: string,
  entries: ReadonlyArray<SetOfMarkEntry>,
  screenMapping: Pick<ScreenMapping, "points" | "scale">,
  options: DrawSetOfMarkOverlayOptions = {},
): string {
  if (entries.length === 0) return pngBase64;
  if (
    !Number.isFinite(screenMapping.scale) ||
    screenMapping.scale <= 0 ||
    !Number.isFinite(screenMapping.points.x) ||
    !Number.isFinite(screenMapping.points.y)
  ) {
    return pngBase64;
  }

  try {
    const decoded = decodePng(pngBase64);
    if (!decoded || decoded.width < 4 || decoded.height < 4) {
      return pngBase64;
    }

    const maxMarks =
      options.maxMarks === undefined
        ? entries.length
        : Math.max(0, Math.min(entries.length, Math.floor(options.maxMarks)));
    if (maxMarks === 0) return pngBase64;

    const { points, scale } = screenMapping;
    const width = decoded.width;
    const height = decoded.height;
    const mapped: MappedMark[] = [];

    for (let i = 0; i < maxMarks; i++) {
      const entry = entries[i]!;
      const rawX0 = (entry.frame.x - points.x) * scale;
      const rawY0 = (entry.frame.y - points.y) * scale;
      const rawX1 = (entry.frame.x + entry.frame.w - points.x) * scale;
      const rawY1 = (entry.frame.y + entry.frame.h - points.y) * scale;

      if (
        !Number.isFinite(rawX0) ||
        !Number.isFinite(rawY0) ||
        !Number.isFinite(rawX1) ||
        !Number.isFinite(rawY1)
      ) {
        continue;
      }
      if (rawX1 <= 0 || rawY1 <= 0 || rawX0 >= width || rawY0 >= height) {
        continue;
      }

      const x0 = Math.max(0, Math.min(width - 1, Math.floor(rawX0)));
      const y0 = Math.max(0, Math.min(height - 1, Math.floor(rawY0)));
      const x1 = Math.max(0, Math.min(width - 1, Math.ceil(rawX1) - 1));
      const y1 = Math.max(0, Math.min(height - 1, Math.ceil(rawY1) - 1));
      if (x1 < x0 || y1 < y0) continue;

      mapped.push({
        markId: entry.markId,
        x0,
        y0,
        x1,
        y1,
        color: accentColorForRole(entry.role),
      });
    }

    if (mapped.length === 0) {
      return pngBase64;
    }

    const img: DecodedPixels = {
      width,
      height,
      channels: decoded.channels,
      data: new Uint8Array(decoded.data),
    };

    const defaultBorderWidth = width >= 300 && height >= 200 ? 2 : 1;
    const borderWidth = Math.max(
      1,
      Math.min(3, Math.round(options.borderWidth ?? defaultBorderWidth)),
    );
    const defaultFontScale = width >= 480 && height >= 320 ? 2 : 1;
    const fontScale = Math.max(1, Math.min(3, Math.round(options.fontScale ?? defaultFontScale)));
    const minX = Math.max(0, Math.round(options.leftInsetPx ?? 0));
    const minY = Math.max(0, Math.round(options.topInsetPx ?? 0));

    // Pass 1: draw all bounding boxes so pills rendered in Pass 2 remain clean and readable.
    for (const mark of mapped) {
      drawBoxOutline(img, mark.x0, mark.y0, mark.x1, mark.y1, borderWidth, mark.color);
    }

    // Pass 2: place and draw crisp numbered tag pills without clipping or overlapping where possible.
    const padX = Math.max(2, fontScale + 1);
    const padY = Math.max(2, fontScale);
    const glyphH = 5 * fontScale;
    const placedPills: PixelRect[] = [];

    for (const mark of mapped) {
      const text = String(mark.markId);
      const glyphW = Math.max(3 * fontScale, text.length * 4 * fontScale - fontScale);
      const pillW = glyphW + padX * 2;
      const pillH = glyphH + padY * 2;

      const pillRect = choosePillRect(mark, pillW, pillH, width, height, minX, minY, placedPills);
      placedPills.push(pillRect);
      drawTagPill(img, pillRect, text, mark.color, padX, padY, fontScale);
    }

    return encodePng(img).toString("base64");
  } catch {
    return pngBase64;
  }
}
