/**
 * Deterministic, non-LLM, fail-closed GUI safety guard for HALO
 *
 * Faithfully ports `desktop-control/core/guard.py` into TypeScript with seamless
 * macOS Accessibility (`AX*`) role normalization. Screen content (control labels
 * and roles) can ONLY raise a verdict toward `review` or `refuse` — never lower it.
 * All verdict reasons are fixed allowlisted codes (never screen text), so every
 * decision is safe for zero-PII logging.
 *
 * @module halo/HaloGuard
 */
import { isHandsOffApp, isTerminalApp } from "./HaloPolicy.ts";

export type GuardBox = readonly [x: number, y: number, w: number, h: number];

export interface GuardFrame {
  readonly id: number;
  readonly width: number;
  readonly height: number;
}

export type GuardControlSource =
  | "tree"
  | "probe"
  | "probe-static"
  | "probe-opener"
  | "focus"
  | "focus-unsure"
  | "focus-search"
  | "focus-page"
  | "focus-document";

export interface GuardControl {
  readonly role: string;
  readonly name: string;
  readonly box: GuardBox;
  readonly number?: number | undefined;
  readonly source?: GuardControlSource | undefined;
}

export type GuardActionKind =
  | "click"
  | "double"
  | "right"
  | "drag"
  | "move"
  | "scroll"
  | "type"
  | "key";

export interface GuardAction {
  readonly kind: string;
  readonly frameId: number;
  readonly point?: readonly [number, number] | undefined;
  readonly points?: ReadonlyArray<readonly [number, number]> | undefined;
  readonly controlNumber?: number | undefined;
  readonly text?: string | undefined;
  readonly combo?: string | undefined;
}

export type GuardVerdictKind = "allow" | "review" | "refuse";

export type GuardEffectKind = "send" | "publish" | "delete" | "pay" | "credentials" | "permission";

export type GuardReasonCode =
  | "ok"
  | "announced"
  | "partial-speech"
  | "out-of-frame"
  | "unknown-control"
  | "wrong-frame"
  | "unidentified-target"
  | "consequential-key"
  | "unknown-kind"
  | "no-text-field"
  | "enter-may-send"
  | "unknown-key"
  | `effect-${GuardEffectKind}`;

export interface GuardVerdict {
  readonly verdict: GuardVerdictKind;
  readonly reason: GuardReasonCode;
}

export interface GuardContext {
  readonly frame: GuardFrame;
  readonly controls: ReadonlyArray<GuardControl>;
  /** True when the caller explicitly marked consequential intent via `reviewNote`. */
  readonly announced?: boolean | undefined;
  /** False for partial voice transcripts (non-reversible actions refused). */
  readonly final?: boolean | undefined;
  /** True only when the AX tree walk was complete (not truncated). */
  readonly complete?: boolean | undefined;
  /** Active front window bounding box in frame coordinates, or null when unknown. */
  readonly active?: GuardBox | null | undefined;
  /** True if input occurred since the controls snapshot was read. */
  readonly stale?: boolean | undefined;
  /** On-demand AX probe at `(x, y)` in frame coordinates. */
  readonly probe?: ((x: number, y: number) => GuardControl | null) | undefined;
  /** On-demand AX focused element lookup. */
  readonly focus?: (() => GuardControl | null) | undefined;
  /** True on the second pass of a flaky-browser double-probe after 150ms. */
  readonly again?: boolean | undefined;
  /** Optional app name (used to classify `cmd+return` as consequential in mail/chat and block terminal newlines). */
  readonly app?: string | undefined;
  /** Optional macOS bundle identifier (used alongside `app` for language-independent terminal/hands-off checks). */
  readonly bundleId?: string | undefined;
  /** Optional user-configured hands-off apps treated as sensitive surfaces. */
  readonly customHandsOffApps?: ReadonlyArray<string> | undefined;
}

export const GUARD_NOTES: Readonly<Partial<Record<GuardReasonCode, string>>> = {
  "no-text-field":
    "The keyboard focus is on a pressable control (button/link/checkbox), not a text field: click a text field first.",
  "enter-may-send":
    "Enter may submit or send in this web form field. For a line break in a text area use Shift+Return (or \\n inside type). To submit, click the button or supply reviewNote first.",
};

// ── Effects & Lexical Tables (ported verbatim from desktop-control/core/guard.py) ──

export const EFFECTS: Readonly<Record<GuardEffectKind, RegExp>> = {
  send: /\b(send|submit|reply|reply all|post|tweet|(?:post |add )comment|absenden|senden|antworten|abschicken)\b/u,
  publish:
    /\b(publish|share|deploy|(?:create|draft|new) release|upload|merge|push|go live|veröffentlichen|teilen|hochladen)\b/u,
  delete:
    /\b(delete|remove|erase|discard|trash|uninstall|wipe|destroy|revoke|empty bin|empty trash|löschen|entfernen|verwerfen|papierkorb|deinstallieren)\b/u,
  pay: /\b(pay|buy|purchase|order|place order|checkout|check out|subscribe|donate|transfer|bezahlen|kaufen|zahlen|bestellen|zahlungspflichtig|abonnieren|überweisen)\b/u,
  credentials:
    /\b(password|passphrase|passcode|pin|secret|token|api key|sign in|log in|login|2fa|otp|one-time code|passwort|kennwort|anmelden|einloggen)\b/u,
  permission:
    /\b(allow|grant|permit|authori[sz]e|trust|install|run anyway|always allow|administrator|sudo|erlauben|zulassen|gewähren|vertrauen|installieren)\b/u,
};

const EFFECT_ENTRIES = Object.entries(EFFECTS) as ReadonlyArray<readonly [GuardEffectKind, RegExp]>;

/** Everyday benign phrases containing a command word; stripped before effect matching. */
export const EVERYDAY =
  /\b(sort order|order by|upload date|merge cells|merge and center|pin tab|remove filter|delete decimal place)\b|^pin to\b/gu;

const LEADS = /^(place|confirm|complete|proceed|empty|jetzt)\b/u;

const OPENERS =
  /^(yes|yeah|yep|sure|ok|okay|alright|all right|fine|please|kindly|now|then|just|and|so|right now|go ahead and|go ahead|continue and|continue to|proceed to|click here to|click to|tap here to|tap to|i want to|i'd like to|i would like to|let me|let's|let us|ja|gern|gerne|klar|bitte|jetzt|dann|sofort|und|weiter und|weiter zu|hier klicken,? um|klicken sie hier,? um|ich möchte|ich will)\b/u;

const SIGNS = /^(?:[^\p{L}\p{N}]|\d{1,3}[.)](?!\d))+/u;

/** A quoted word followed by more words mentions a command rather than issuing one. */
const MENTION = /^["'“”„«»‘’‹›]\s*[^"'“”„«»‘’‹›]+["'“”„«»‘’‹›]\s*\w/u;

/** German puts the verb last: a long link ending with a command verb still counts. */
const LAST =
  /\b(absenden|senden|antworten|abschicken|veröffentlichen|teilen|hochladen|löschen|entfernen|verwerfen|deinstallieren|bezahlen|zahlen|kaufen|bestellen|abonnieren|überweisen|anmelden|einloggen|erlauben|zulassen|installieren)$/u;

const OPEN_CODES = /\b(postal|post|zip|promo|discount|coupon|voucher|gift|country|area) code\b/gu;

const SECRET =
  /\b(password|passphrase|passcode|pin|code|secret|token|api key|otp|2fa|one-time|cvc|cvv|tan|passwort|kennwort|geheimzahl)\b/u;

const AFFIRM =
  /^(ok|okay|yes|continue|proceed|confirm|replace|overwrite|ja|weiter|fortfahren|bestätigen|ersetzen|überschreiben)\b/u;

const COUNT = /\s*\(?\d+\)?$/u;
const FILE_NAME = /\.[a-z0-9]{1,5}$/u;

// ── Role Tables & macOS AX Normalization ─────────────────────────────────────

const AX_ROLE_MAP: Readonly<Record<string, string>> = {
  axbutton: "button",
  axmenubutton: "push button menu",
  axpopupbutton: "combo box",
  axcombobox: "combo box",
  axcheckbox: "check box",
  axradiobutton: "radio button",
  axswitch: "switch",
  axtoggle: "toggle button",
  axlink: "link",
  axmenuitem: "menu item",
  axmenubaritem: "menu",
  axmenu: "menu",
  axtextfield: "text",
  axsearchfield: "text",
  axtextarea: "text area",
  axsecuretextfield: "password text",
  axstatictext: "label",
  axheading: "heading",
  axlist: "list",
  axrow: "list item",
  axoutlinerow: "tree item",
  axoutline: "tree",
  axtable: "table",
  axcell: "table cell",
  axtab: "page tab",
  axtabgroup: "page tab list",
  axwindow: "window",
  axapplication: "application",
  axgroup: "group",
  axscrollarea: "scroll pane",
  axsplitgroup: "split pane",
  axwebarea: "document web",
  axsheet: "dialog",
  axdialog: "dialog",
  axalert: "alert",
  axincrementor: "spin button",
  axslider: "slider",
  axtoolbar: "tool bar",
  axmenubar: "menu bar",
  axsplitter: "separator",
  axunknown: "unknown",
};

/** Normalize macOS `AX*` role names into desktop-control canonical roles. */
export function normalizeRole(role: string, subrole?: string): string {
  const r = role.trim().toLowerCase();
  const sr = subrole?.trim().toLowerCase();
  if (sr === "axsecuretextfield" || sr === "axpasswordfield") return "password text";
  if (sr === "axdialog" || sr === "axsheet") return "dialog";
  if (sr === "axsystemdialog" || sr === "axalert") return "alert";
  if (sr === "axtabbutton") return "page tab";
  return AX_ROLE_MAP[r] ?? r;
}

export const CREDENTIAL_ROLES: ReadonlySet<string> = new Set([
  "password text",
  "password",
  "password field",
  "passwordbox",
]);

export const DIALOG_ROLES: ReadonlySet<string> = new Set([
  "alert",
  "dialog",
  "alert dialog",
  "authentication dialog",
]);

export const ALERT_ROLES: ReadonlySet<string> = new Set([
  "alert",
  "alert dialog",
  "authentication dialog",
]);

export const CONTAINER_ROLES: ReadonlySet<string> = new Set([
  "",
  "window",
  "frame",
  "pane",
  "panel",
  "filler",
  "document",
  "document frame",
  "document web",
  "scroll pane",
  "application",
  "unknown",
  "layered pane",
  "root pane",
  "viewport",
  "group",
  "section",
  "canvas",
]);

export const TEXT_ROLES: ReadonlySet<string> = new Set([
  "text",
  "text area",
  "entry",
  "text box",
  "document text",
  "paragraph",
]);

export const FIELD_ROLES: ReadonlySet<string> = new Set([
  "text",
  "text area",
  "entry",
  "text box",
  "document text",
]);

export const LINE_ROLES: ReadonlySet<string> = new Set([
  "text",
  "entry",
  "text box",
  "spin button",
  "combo box",
  ...CREDENTIAL_ROLES,
]);

export const LABEL_ROLES: ReadonlySet<string> = new Set(["label", "static", "heading"]);

export const CONTENT_ROLES: ReadonlySet<string> = new Set([
  "list item",
  "tree item",
  "table cell",
  "page tab",
]);

export const OPTION_ROLES: ReadonlySet<string> = new Set(["list item", "tree item"]);

const PLACES: ReadonlySet<string> = new Set(["trash", "papierkorb"]);

export const STATIC_ROLES: ReadonlySet<string> = new Set([
  "label",
  "static",
  "heading",
  "paragraph",
  "section",
  "panel",
  "filler",
  "scroll pane",
  "split pane",
  "viewport",
  "grouping",
  "group",
  "list",
  "list box",
  "tree",
  "tree table",
  "table",
  "table row",
  "page tab list",
  "document text",
  "document spreadsheet",
  "document frame",
  "form",
  "article",
  "landmark",
  "status bar",
  "tool bar",
  "menu bar",
  "separator",
  "block quote",
  "description list",
  "layered pane",
]);

export const ITEM_ROLES: ReadonlySet<string> = new Set([
  "table cell",
  "list item",
  "tree item",
  "icon",
  "desktop icon",
  "menu item",
  "menu",
  "check menu item",
  "radio menu item",
  "page tab",
  "link",
  "combo box",
]);

export const INPUT_ROLES: ReadonlySet<string> = new Set([
  ...TEXT_ROLES,
  "table cell",
  "list item",
  "tree item",
  "check box",
  "radio button",
  "combo box",
  "spin button",
  "slider",
  "toggle button",
  "switch",
  "page tab",
]);

export const PRESSED_ROLES: ReadonlySet<string> = new Set([
  "button",
  "push button",
  "toggle button",
  "push button menu",
  "check box",
  "radio button",
  "switch",
  "link",
  "menu item",
  "check menu item",
  "radio menu item",
  "page tab",
]);

const COMMIT_EFFECTS: ReadonlySet<GuardEffectKind> = new Set([
  "send",
  "publish",
  "pay",
  "credentials",
  "permission",
]);

const KNOWN_KINDS: ReadonlySet<string> = new Set([
  "click",
  "double",
  "right",
  "drag",
  "move",
  "scroll",
  "type",
  "key",
]);

const INPUT_KINDS: ReadonlySet<string> = new Set([
  "click",
  "double",
  "right",
  "drag",
  "move",
  "scroll",
  "type",
  "key",
]);

const REVERSIBLE_KINDS: ReadonlySet<string> = new Set(["move", "scroll"]);

// ── Key Chord Normalization ──────────────────────────────────────────────────

export interface NormalizedChord {
  readonly mods: ReadonlySet<string>;
  readonly key: string;
}

const MOD_ALIASES: Readonly<Record<string, string>> = {
  shift: "shift",
  shift_l: "shift",
  shift_r: "shift",
  ctrl: "ctrl",
  control: "ctrl",
  control_l: "ctrl",
  control_r: "ctrl",
  alt: "alt",
  alt_l: "alt",
  alt_r: "alt",
  opt: "alt",
  option: "alt",
  altgr: "altgr",
  cmd: "super",
  command: "super",
  super: "super",
  super_l: "super",
  super_r: "super",
  meta: "super",
  meta_l: "super",
  meta_r: "super",
  win: "super",
  windows: "super",
  fn: "fn",
  function: "fn",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  return: "return",
  enter: "return",
  kp_enter: "return",
  linefeed: "return",
  iso_enter: "return",
  space: "space",
  " ": "space",
  delete: "delete",
  del: "delete",
  forwarddelete: "forwarddelete",
  forward_delete: "forwarddelete",
  kp_delete: "forwarddelete",
  backspace: "backspace",
  bs: "backspace",
  tab: "tab",
  iso_left_tab: "tab",
  escape: "escape",
  esc: "escape",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  home: "home",
  end: "end",
  pageup: "pageup",
  page_up: "pageup",
  prior: "pageup",
  pagedown: "pagedown",
  page_down: "pagedown",
  next: "pagedown",
  insert: "insert",
  help: "help",
  caps_lock: "capslock",
  capslock: "capslock",
  minus: "-",
  equal: "=",
  plus: "+",
  underscore: "_",
  comma: ",",
  period: ".",
  slash: "/",
  backslash: "\\",
  semicolon: ";",
  apostrophe: "'",
  quote: "'",
  quotedbl: '"',
  grave: "`",
  asciitilde: "~",
  bracketleft: "[",
  bracketright: "]",
  braceleft: "{",
  braceright: "}",
  bar: "|",
  colon: ":",
  less: "<",
  greater: ">",
  question: "?",
  exclam: "!",
  at: "@",
  numbersign: "#",
  dollar: "$",
  percent: "%",
  asciicircum: "^",
  ampersand: "&",
  asterisk: "*",
  parenleft: "(",
  parenright: ")",
  ...Object.fromEntries(
    [
      "kp_0",
      "kp_1",
      "kp_2",
      "kp_3",
      "kp_4",
      "kp_5",
      "kp_6",
      "kp_7",
      "kp_8",
      "kp_9",
      "kp_decimal",
      "kp_multiply",
      "kp_add",
      "kp_subtract",
      "kp_divide",
      "kp_equal",
      "kp_clear",
    ].map((k) => [k, k]),
  ),
};

const KNOWN_KEY_NAME = /^(?:f(?:[1-9]|1[0-9]|20)|[a-z0-9`\-=[\]\\;',./!@#$%^&*()_+{}|:"<>?~])$/;

const MAIL_OR_CHAT_APP =
  /\b(mail|messages|outlook|airmail|spark|mimestream|thunderbird|slack|discord|whatsapp|telegram|signal|teams|messenger|beeper|element|mattermost|zulip)\b/i;

function splitComboTokens(combo: string): { modTokens: string[]; keyToken: string } | null {
  const trimmed = combo.trim();
  if (!trimmed) return null;
  if (trimmed === "+") {
    return { modTokens: [], keyToken: "+" };
  }
  // Support trailing "+" such as "cmd++" or "cmd+shift++" matching Keys.swift.
  if (trimmed.endsWith("++")) {
    const prefix = trimmed.slice(0, -2);
    const modTokens = prefix ? prefix.split("+") : [];
    if (modTokens.some((p) => p.trim().length === 0)) return null;
    return { modTokens, keyToken: "+" };
  }
  const parts = trimmed.split("+");
  if (parts.some((p) => p.trim().length === 0)) return null;
  const keyToken = parts.pop()!.trim();
  return { modTokens: parts, keyToken };
}

export function normalKey(combo: string): NormalizedChord | null {
  if (combo === "\n" || combo === "\r") {
    return { mods: new Set(), key: "return" };
  }
  const parsed = splitComboTokens(combo);
  if (!parsed) return null;

  const mods = new Set<string>();
  for (const part of parsed.modTokens) {
    const mod = MOD_ALIASES[part.trim().toLowerCase()];
    if (!mod) return null;
    mods.add(mod);
  }

  const lastRaw = parsed.keyToken;
  const lower = lastRaw.toLowerCase();
  const mapped = KEY_ALIASES[lower];
  if (mapped) {
    return { mods, key: mapped };
  }
  if (/^[A-Z]$/.test(lastRaw) && mods.size > 0) {
    mods.add("shift");
    return { mods, key: lower };
  }
  if (KNOWN_KEY_NAME.test(lower)) {
    return { mods, key: lower };
  }
  // Single non-ASCII Unicode character (e.g. accented key) supported by Keys.swift.
  if ([...lastRaw].length === 1 && (lastRaw.codePointAt(0) ?? 0) > 127) {
    return { mods, key: lastRaw };
  }
  return null;
}

function isPressableKey(combo: string): boolean {
  const parsed = splitComboTokens(combo);
  if (!parsed) return false;
  for (const part of parsed.modTokens) {
    if (!MOD_ALIASES[part.trim().toLowerCase()]) return false;
  }
  const main = parsed.keyToken;
  return (
    /^[A-Za-z0-9_.\-`[\]\\;',/!@#$%^&*()+{}|:"<>?~]{1,32}$/.test(main) ||
    ([...main].length === 1 && (main.codePointAt(0) ?? 0) > 127)
  );
}

function isConsequentialChord(
  chord: NormalizedChord,
  app?: string,
  bundleId?: string,
  sensitiveSurface = false,
): boolean {
  const { mods, key } = chord;
  // shift+delete / shift+forward_delete
  if ((key === "delete" || key === "forwarddelete") && mods.size === 1 && mods.has("shift")) {
    return true;
  }
  // Spotlight launcher bypass: cmd+space opens global app/script launcher from anywhere.
  if (key === "space" && mods.has("super")) {
    return true;
  }
  // macOS destructive chords: cmd+backspace / cmd+delete (Move to Trash / delete line),
  // cmd+shift+backspace / cmd+shift+delete (Empty Trash), and cmd+q (Quit app).
  if ((key === "backspace" || key === "delete") && mods.has("super")) {
    return true;
  }
  if (key === "q" && mods.has("super") && !mods.has("ctrl") && !mods.has("alt")) {
    return true;
  }
  // Clipboard read/write onto sensitive/credential surfaces (password fields, vaults, terminals, security dialogs)
  if ((key === "v" || key === "c" || key === "x") && mods.has("super") && sensitiveSurface) {
    return true;
  }
  // Return/Enter and TTY newline control chords (ctrl+m = CR, ctrl+j = LF) in terminal/scripting apps
  if (isTerminalApp(app, bundleId)) {
    if (key === "return") return true;
    if ((key === "m" || key === "j") && mods.has("ctrl")) return true;
  }
  // alt+s
  if (key === "s" && mods.size === 1 && mods.has("alt")) return true;
  // ctrl+return (sends in mail/chat clients)
  if (key === "return" && mods.has("ctrl")) return true;
  // cmd+return or cmd+shift+d in mail/chat apps
  if (app && MAIL_OR_CHAT_APP.test(app)) {
    if (key === "return" && mods.has("super") && !mods.has("shift") && !mods.has("alt")) {
      return true;
    }
    if (key === "d" && mods.has("super") && mods.has("shift")) {
      return true;
    }
  }
  return false;
}

function isCommitChord(chord: NormalizedChord): boolean {
  const { mods, key } = chord;
  if (mods.size === 0 && (key === "return" || key === "space" || key === "delete")) return true;
  if (mods.size === 1 && mods.has("ctrl") && key === "d") return true;
  if (key === "return" && mods.size > 0) return true;
  return false;
}

// ── Core Classification Helpers ──────────────────────────────────────────────

function inside(box: GuardBox, x: number, y: number): boolean {
  const [left, top, width, height] = box;
  return left <= x && x < left + width && top <= y && y < top + height;
}

function centerOf(box: GuardBox): readonly [number, number] {
  return [Math.round(box[0] + box[2] / 2), Math.round(box[1] + box[3] / 2)];
}

function stripOpenerHead(name: string): readonly [string, boolean] {
  if (MENTION.test(name)) return ["", false];
  let head = name;
  let opened = false;
  for (let i = 0; i < 4; i++) {
    const cleaned = head.replace(SIGNS, "");
    const next = cleaned.replace(OPENERS, "");
    if (next === cleaned) {
      head = cleaned;
      break;
    }
    head = next;
    opened = true;
  }
  return [head.replace(SIGNS, ""), opened];
}

function fullMatchEffect(bareName: string): GuardEffectKind | null {
  for (const [kind, re] of EFFECT_ENTRIES) {
    const m = re.exec(bareName);
    if (m && m.index === 0 && m[0].length === bareName.length) {
      return kind;
    }
  }
  return null;
}

function matchStartEffect(head: string): GuardEffectKind | null {
  for (const [kind, re] of EFFECT_ENTRIES) {
    const m = re.exec(head);
    if (m && m.index === 0) {
      return kind;
    }
  }
  return null;
}

/**
 * Determine the consequential effect offered by a single UI control, or `null`.
 */
export function effect(control: GuardControl): GuardEffectKind | null {
  const role = normalizeRole(control.role);
  if (CREDENTIAL_ROLES.has(role)) return "credentials";

  const name = control.name.toLowerCase().replace(EVERYDAY, " ").trim().replace(/\s+/g, " ");
  if (!name) return null;
  if (name === "comment") return "send";

  const words = name.split(" ").length;
  const [head, opened] = stripOpenerHead(name);
  const begins = matchStartEffect(head);
  let command = LEADS.test(head) || begins !== null;
  if (CONTENT_ROLES.has(role) && opened && begins !== "delete") {
    command = false;
  }
  if (role === "link" && LAST.test(name.replace(/[ .!?\u2026]+$/u, ""))) {
    command = true;
  }
  const content = words > 3 && !command;
  if (role === "link" && words > 4 && content) {
    return null;
  }
  if (CONTENT_ROLES.has(role)) {
    const bareName = name.replace(/^[ .:!?\u2026]+|[ .:!?\u2026]+$/gu, "");
    if (PLACES.has(bareName.replace(COUNT, ""))) {
      return null;
    }
    const whole = fullMatchEffect(bareName);
    if (whole !== null || !OPTION_ROLES.has(role) || content || FILE_NAME.test(bareName)) {
      return whole;
    }
  }
  for (const [kind, pattern] of EFFECT_ENTRIES) {
    if (pattern.test(name)) return kind;
  }
  return null;
}

function isSecretControl(control: GuardControl): boolean {
  const role = normalizeRole(control.role);
  const name = control.name.toLowerCase().replace(OPEN_CODES, " ");
  return CREDENTIAL_ROLES.has(role) || SECRET.test(name);
}

function hasSecretFields(controls: ReadonlyArray<GuardControl>): boolean {
  const fields = controls.filter((c) => LINE_ROLES.has(normalizeRole(c.role)));
  if (fields.some(isSecretControl)) return true;
  return (
    fields.some((f) => f.name.trim().length === 0) &&
    controls.some((c) => LABEL_ROLES.has(normalizeRole(c.role)) && isSecretControl(c))
  );
}

/** True when the application only reported the page or window at a point (flaky browser AX). */
export function bare(control: GuardControl): boolean {
  const role = normalizeRole(control.role);
  return (
    role === "document web" ||
    (control.source === "probe-static" && (role === "frame" || role === "window"))
  );
}

function hitControl(
  controls: ReadonlyArray<GuardControl>,
  x: number,
  y: number,
): GuardControl | null {
  let best: GuardControl | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const control of controls) {
    if (CONTAINER_ROLES.has(normalizeRole(control.role))) continue;
    if (inside(control.box, x, y)) {
      const area = control.box[2] * control.box[3];
      if (best === null || area < bestArea) {
        best = control;
        bestArea = area;
      }
    }
  }
  return best;
}

function isIdentified(control: GuardControl | null): boolean {
  if (!control) return false;
  const role = normalizeRole(control.role);
  if (CONTAINER_ROLES.has(role)) return false;
  return (
    effect(control) !== null ||
    control.name.trim().length > 0 ||
    TEXT_ROLES.has(role) ||
    role === "table cell"
  );
}

function isHarmless(control: GuardControl): boolean {
  return control.source === "probe-static" && STATIC_ROLES.has(normalizeRole(control.role));
}

function isNamelessAction(control: GuardControl): boolean {
  const role = normalizeRole(control.role);
  return (
    control.name.trim().length === 0 &&
    !TEXT_ROLES.has(role) &&
    !CONTAINER_ROLES.has(role) &&
    !STATIC_ROLES.has(role) &&
    role !== "table cell"
  );
}

function isAskingDialog(dialog: GuardControl, controls: ReadonlyArray<GuardControl>): boolean {
  const role = normalizeRole(dialog.role);
  if (ALERT_ROLES.has(role)) return true;
  if (!DIALOG_ROLES.has(role)) return false;
  const within = controls.filter((c) => c !== dialog && inside(dialog.box, ...centerOf(c.box)));
  return (
    within.some((c) => AFFIRM.test(c.name.trim().toLowerCase())) &&
    !within.some((c) => INPUT_ROLES.has(normalizeRole(c.role)))
  );
}

function inAlert(controls: ReadonlyArray<GuardControl>, x: number, y: number): boolean {
  return controls.some((c) => inside(c.box, x, y) && isAskingDialog(c, controls));
}

function detectSurfaces(
  controls: ReadonlyArray<GuardControl>,
  frame: GuardFrame,
): Array<readonly [GuardBox, GuardEffectKind]> {
  const passwords = controls.filter((c) => CREDENTIAL_ROLES.has(normalizeRole(c.role)));
  const found: Array<readonly [GuardBox, GuardEffectKind]> = [];
  const held = new Set<GuardControl>();

  for (const control of controls) {
    const role = normalizeRole(control.role);
    if (!DIALOG_ROLES.has(role)) continue;
    const within = controls.filter((c) => c !== control && inside(control.box, ...centerOf(c.box)));
    const insidePasswords = passwords.filter((p) => within.includes(p));
    for (const p of insidePasswords) held.add(p);

    const effects = [control, ...within]
      .map(effect)
      .filter((e): e is GuardEffectKind => e !== null);

    if (role === "authentication dialog" || insidePasswords.length > 0) {
      found.push([control.box, "credentials"]);
    } else if (effects.length > 0) {
      found.push([control.box, effects[0]!]);
    } else if (isAskingDialog(control, controls) || !within.some((c) => c.name.trim().length > 0)) {
      found.push([control.box, "permission"]);
    }
  }

  // Whole-frame credential surface whenever any password field exists outside a dialog.
  if (passwords.some((p) => !held.has(p))) {
    found.push([[0, 0, frame.width, frame.height], "credentials"]);
  }

  found.sort((a, b) => (a[1] === "credentials" ? 0 : 1) - (b[1] === "credentials" ? 0 : 1));
  return found;
}

function controlByNumber(controls: ReadonlyArray<GuardControl>, num: number): GuardControl | null {
  return controls.find((c) => c.number === num) ?? null;
}

function actionPoints(
  action: GuardAction,
  controls: ReadonlyArray<GuardControl>,
): ReadonlyArray<readonly [number, number]> {
  if (action.kind === "click" || action.kind === "double" || action.kind === "right") {
    if (typeof action.controlNumber === "number") {
      const ctrl = controlByNumber(controls, action.controlNumber);
      return ctrl ? [centerOf(ctrl.box)] : [];
    }
    if (action.point) return [action.point];
  }
  if (action.points && action.points.length > 0) return action.points;
  if (action.point) return [action.point];
  return [];
}

function isContextKnown(ctx: GuardContext): boolean {
  return (
    ctx.complete === true && ctx.active !== null && ctx.active !== undefined && ctx.stale !== true
  );
}

function isInsideActive(ctx: GuardContext, x: number, y: number): boolean {
  return ctx.active !== null && ctx.active !== undefined && inside(ctx.active, x, y);
}

function focusedOf(ctx: GuardContext): GuardControl | null {
  const found = ctx.focus?.() ?? null;
  if (!found || found.source === "focus-unsure") return null;
  return found;
}

export class HaloGuard {
  check(action: GuardAction, context: GuardContext): GuardVerdict {
    const kind = action.kind;
    if (!KNOWN_KINDS.has(kind)) {
      return { verdict: "refuse", reason: "unknown-kind" };
    }
    if (action.frameId !== context.frame.id) {
      return { verdict: "refuse", reason: "wrong-frame" };
    }
    if (context.final === false && !REVERSIBLE_KINDS.has(kind)) {
      return { verdict: "refuse", reason: "partial-speech" };
    }
    if (
      (kind === "click" || kind === "double" || kind === "right") &&
      typeof action.controlNumber === "number"
    ) {
      if (!controlByNumber(context.controls, action.controlNumber)) {
        return { verdict: "refuse", reason: "unknown-control" };
      }
    }
    const pts = actionPoints(action, context.controls);
    for (const [x, y] of pts) {
      if (x < 0 || x >= context.frame.width || y < 0 || y >= context.frame.height) {
        return { verdict: "refuse", reason: "out-of-frame" };
      }
    }

    // Memoize per-point probes when announced so inert check + classify share one probe.
    let ctx = context;
    if (context.announced && context.probe) {
      const asked = new Map<string, GuardControl | null>();
      const rawProbe = context.probe;
      ctx = {
        ...context,
        probe: (x, y) => {
          const key = `${x},${y}`;
          if (!asked.has(key)) asked.set(key, rawProbe(x, y));
          return asked.get(key) ?? null;
        },
      };
    }

    const result = this.classify(action, ctx);
    if (
      result.verdict === "allow" &&
      ctx.announced === true &&
      INPUT_KINDS.has(kind) &&
      !this.isInert(action, ctx)
    ) {
      return { verdict: "review", reason: "announced" };
    }
    return result;
  }

  /**
   * True when a click landed on a bare `document web` or static `window`/`frame` —
   * triggers the 150ms double-probe in `HaloService` for flaky browsers.
   */
  unanswered(action: GuardAction, context: GuardContext): boolean {
    if (action.kind !== "click" && action.kind !== "double" && action.kind !== "right") {
      return false;
    }
    const pts = actionPoints(action, context.controls);
    if (pts.length === 0) return false;
    for (const [x, y] of pts) {
      const asked = context.probe?.(x, y) ?? null;
      if (!asked || !bare(asked)) return false;
    }
    return true;
  }

  empty(action: GuardAction, verdict: GuardVerdict, context: GuardContext): boolean {
    return (
      verdict.reason === "unidentified-target" &&
      this.targets(action, context.controls).every((hint) => hint === null)
    );
  }

  private isInert(action: GuardAction, context: GuardContext): boolean {
    const kind = action.kind;
    if (kind === "move" || kind === "scroll") return true;
    if (kind === "type") {
      const text = action.text ?? "";
      return !/[\r\n]/.test(text);
    }
    if (kind === "key") {
      const chord = normalKey(action.combo ?? "");
      return chord !== null && !isCommitChord(chord);
    }
    if (kind !== "click") return false;
    const pts = actionPoints(action, context.controls);
    const hints = this.targets(action, context.controls);
    for (let i = 0; i < pts.length; i++) {
      const [x, y] = pts[i]!;
      const hint = hints[i] ?? null;
      const asked = context.probe?.(x, y) ?? null;
      if (asked?.source === "probe-opener") continue;
      const seen = [hint, asked].filter((c): c is GuardControl => c !== null);
      if (seen.length === 0 || seen.some((c) => !FIELD_ROLES.has(normalizeRole(c.role)))) {
        return false;
      }
    }
    return true;
  }

  private classify(action: GuardAction, context: GuardContext): GuardVerdict {
    const kind = action.kind;
    if (!INPUT_KINDS.has(kind) || kind === "move" || kind === "scroll") {
      return { verdict: "allow", reason: "ok" };
    }

    const controls = context.controls;
    const offered = new Set<GuardEffectKind>();
    for (const c of controls) {
      const e = effect(c);
      if (e !== null) offered.add(e);
    }
    const surfaces = detectSurfaces(controls, context.frame);

    if (kind === "click" || kind === "double" || kind === "right" || kind === "drag") {
      return this.classifyPointer(action, context, surfaces);
    }

    if (kind === "key") {
      const combo = action.combo ?? "";
      const chord = normalKey(combo);
      if (chord === null && !isPressableKey(combo)) {
        return { verdict: "refuse", reason: "unknown-key" };
      }
      const heldForKey = focusedOf(context);
      if (chord === null) {
        return this.classifyCommit(null, context, offered, surfaces, heldForKey);
      }
      const sensitiveSurface =
        surfaces.some((s) => s[1] === "credentials") ||
        hasSecretFields(controls) ||
        (heldForKey !== null && isSecretControl(heldForKey)) ||
        isHandsOffApp(context.app, context.customHandsOffApps, context.bundleId);
      if (isConsequentialChord(chord, context.app, context.bundleId, sensitiveSurface)) {
        return { verdict: "review", reason: "consequential-key" };
      }
      if (isCommitChord(chord)) {
        return this.classifyCommit(chord, context, offered, surfaces, heldForKey);
      }
      return { verdict: "allow", reason: "ok" };
    }

    // kind === "type"
    const text = action.text ?? "";
    const held = focusedOf(context);
    if (held !== null && PRESSED_ROLES.has(normalizeRole(held.role))) {
      return { verdict: "refuse", reason: "no-text-field" };
    }
    if (held !== null && isSecretControl(held)) {
      return { verdict: "review", reason: "effect-credentials" };
    }
    if (
      held === null &&
      (hasSecretFields(controls) || (offered.has("credentials") && !isContextKnown(context)))
    ) {
      return { verdict: "review", reason: "effect-credentials" };
    }

    const asking = controls.some((c) => isAskingDialog(c, controls));
    if (surfaces.length > 0 && (surfaces[0]![1] === "credentials" || asking)) {
      const holding = this.holdingSurfaces(surfaces, held);
      if (holding.length > 0) {
        return { verdict: "review", reason: `effect-${holding[0]![1]}` };
      }
    }

    // Terminal / shell emulators execute commands on newline even when exposed as AXTextArea.
    if (
      (text.includes("\n") || text.includes("\r")) &&
      isTerminalApp(context.app, context.bundleId)
    ) {
      return { verdict: "review", reason: "consequential-key" };
    }

    if (
      !text.includes("\r") &&
      text.includes("\n") &&
      held !== null &&
      normalizeRole(held.role) === "text area"
    ) {
      return { verdict: "allow", reason: "ok" };
    }
    if (text.includes("\n") || text.includes("\r")) {
      return this.classifyCommit(
        { mods: new Set(), key: "return" },
        context,
        offered,
        surfaces,
        held,
      );
    }
    if (held === null && text.includes(" ") && [...offered].some((e) => COMMIT_EFFECTS.has(e))) {
      return { verdict: "review", reason: "unidentified-target" };
    }
    return { verdict: "allow", reason: "ok" };
  }

  private classifyPointer(
    action: GuardAction,
    context: GuardContext,
    surfaces: ReadonlyArray<readonly [GuardBox, GuardEffectKind]>,
  ): GuardVerdict {
    const controls = context.controls;
    const pts = actionPoints(action, controls);
    const hints = this.targets(action, controls);

    for (let i = 0; i < pts.length; i++) {
      const [x, y] = pts[i]!;
      let hint = hints[i] ?? null;
      const asked = context.probe?.(x, y) ?? null;

      if (hint !== null && asked !== null && isNamelessAction(hint)) {
        hint = effect(hint) ? hint : null;
      }
      if (asked?.source === "probe-opener") {
        continue;
      }

      const seen = [hint, asked].filter((c): c is GuardControl => c !== null);
      for (const control of seen) {
        if (FIELD_ROLES.has(normalizeRole(control.role))) continue;
        const found = effect(control);
        if (found) {
          return { verdict: "review", reason: `effect-${found}` };
        }
      }

      const credential = surfaces.find((s) => s[1] === "credentials" && inside(s[0], x, y));
      if (credential) {
        return { verdict: "review", reason: "effect-credentials" };
      }

      if (inAlert(controls, x, y) && seen.some((c) => AFFIRM.test(c.name.trim().toLowerCase()))) {
        return { verdict: "review", reason: "effect-permission" };
      }

      if (
        seen.some((c) => isIdentified(c) || isHarmless(c)) &&
        !seen.some((c) => isNamelessAction(c))
      ) {
        continue;
      }

      const surface = surfaces.find((s) => inside(s[0], x, y));
      const offers = surface !== undefined || controls.some((c) => effect(c) !== null);
      const nothing = seen.every((c) => bare(c));
      const page = asked !== null && normalizeRole(asked.role) === "document web";

      if (nothing && isContextKnown(context) && isInsideActive(context, x, y)) {
        if (!offers && !page) continue;
        if (page && context.again === true && surface === undefined) continue;
      }

      return {
        verdict: "review",
        reason: surface ? `effect-${surface[1]}` : "unidentified-target",
      };
    }

    return { verdict: "allow", reason: "ok" };
  }

  private holdingSurfaces(
    surfaces: ReadonlyArray<readonly [GuardBox, GuardEffectKind]>,
    target: GuardControl | null,
  ): ReadonlyArray<readonly [GuardBox, GuardEffectKind]> {
    if (!target || target.box[2] <= 0 || target.box[3] <= 0) return surfaces;
    const [cx, cy] = centerOf(target.box);
    return surfaces.filter((s) => inside(s[0], cx, cy));
  }

  private classifyCommit(
    chord: NormalizedChord | null,
    context: GuardContext,
    offered: ReadonlySet<GuardEffectKind>,
    surfaces: ReadonlyArray<readonly [GuardBox, GuardEffectKind]>,
    target: GuardControl | null,
  ): GuardVerdict {
    const activeSurfaces = this.holdingSurfaces(surfaces, target);
    if (activeSurfaces.length > 0) {
      return { verdict: "review", reason: `effect-${activeSurfaces[0]![1]}` };
    }
    if (chord === null) {
      if (target !== null || offered.size > 0 || !isContextKnown(context)) {
        return { verdict: "review", reason: "unidentified-target" };
      }
      return { verdict: "allow", reason: "ok" };
    }

    const role = target ? normalizeRole(target.role) : "";
    const plainReturn = chord.key === "return" && chord.mods.size === 0;

    if (target !== null && chord.key === "return") {
      if (plainReturn && target.source === "focus-search") {
        return { verdict: "allow", reason: "ok" };
      }
      const isShiftOnly = chord.mods.size === 1 && chord.mods.has("shift");
      if (target.source === "focus-page" && (!isShiftOnly || role !== "text area")) {
        return context.announced === true
          ? { verdict: "review", reason: "announced" }
          : { verdict: "refuse", reason: "enter-may-send" };
      }
    }

    if (target !== null) {
      const found = effect(target);
      if (found) return { verdict: "review", reason: `effect-${found}` };
    }

    if (TEXT_ROLES.has(role) && (chord.key === "space" || chord.key === "delete")) {
      return { verdict: "allow", reason: "ok" };
    }

    if (chord.key === "delete" || chord.key === "d") {
      if (target !== null || offered.size > 0 || !isContextKnown(context)) {
        return { verdict: "review", reason: "unidentified-target" };
      }
      return { verdict: "allow", reason: "ok" };
    }

    if (target?.source === "focus-document") {
      return { verdict: "allow", reason: "ok" };
    }
    if (ITEM_ROLES.has(role)) {
      return { verdict: "allow", reason: "ok" };
    }
    if ([...offered].some((e) => COMMIT_EFFECTS.has(e)) || !isContextKnown(context)) {
      return { verdict: "review", reason: "unidentified-target" };
    }
    if (target !== null && isNamelessAction(target)) {
      return { verdict: "review", reason: "unidentified-target" };
    }
    return { verdict: "allow", reason: "ok" };
  }

  private targets(
    action: GuardAction,
    controls: ReadonlyArray<GuardControl>,
  ): Array<GuardControl | null> {
    if (action.kind !== "drag" && typeof action.controlNumber === "number") {
      return [controlByNumber(controls, action.controlNumber)];
    }
    return actionPoints(action, controls).map(([x, y]) => hitControl(controls, x, y));
  }
}
