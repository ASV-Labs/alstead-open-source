export interface HaloOverlayHtmlOptions {
  /** Platform label used solely to format the emergency kill shortcut hint. */
  readonly platform?: NodeJS.Platform;
  /** Optional formatted global stop shortcut label (e.g. "⌘ Shift Esc"). */
  readonly shortcutLabel?: string;
}

function escapeHtmlText(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Self-contained HTML/CSS/Canvas document for the transparent, frameless,
 * non-focusable (`focusable: false`) HALO click-through overlay window.
 *
 * - 0 external dependencies (zero network requests, strict CSP).
 * - Drop of Ink presence with spring physics and automatic rAF sleep (0% CPU when idle).
 * - Fading teaching shapes (`circle`, `arrow`, `rect`, `text`, `stroke`).
 * - Non-focus-stealing Approval HUD that toggles `setInteractiveRegion` ONLY while hovered.
 */
export function buildHaloOverlayHtml(options?: HaloOverlayHtmlOptions): string {
  const defaultHint = options?.platform === "darwin" ? "⌘ Shift Esc" : "Ctrl+Alt+Esc";
  const shortcutHint = escapeHtmlText(options?.shortcutLabel?.trim() || defaultHint);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>HALO Overlay</title>
<style>
  *, *::before, *::after {
    box-sizing: border-box;
  }
  html, body {
    margin: 0;
    padding: 0;
    width: 100vw;
    height: 100vh;
    overflow: hidden;
    background: transparent;
    user-select: none;
    -webkit-user-select: none;
    pointer-events: none;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  #canvas {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    display: block;
    pointer-events: none;
  }
  #approval-hud {
    position: fixed;
    top: 0;
    left: 0;
    width: 344px;
    max-width: calc(100vw - 32px);
    padding: 14px 15px 12px;
    border-radius: 14px;
    background: rgba(15, 17, 23, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow:
      0 18px 42px rgba(0, 0, 0, 0.48),
      0 2px 8px rgba(0, 0, 0, 0.28),
      inset 0 1px 0 rgba(255, 255, 255, 0.08);
    color: #f3f4f6;
    pointer-events: auto;
    opacity: 0;
    transform: translate3d(0, 6px, 0) scale(0.985);
    transition: opacity 150ms cubic-bezier(0.2, 0.8, 0.2, 1), transform 170ms cubic-bezier(0.2, 0.8, 0.2, 1);
    will-change: transform, opacity;
  }
  #approval-hud.visible {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1);
  }
  #approval-hud[hidden] {
    display: none;
  }
  .hud-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .hud-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .hud-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #fb7185;
    box-shadow: 0 0 10px rgba(251, 113, 133, 0.75);
    flex-shrink: 0;
  }
  .hud-kicker {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: rgba(243, 244, 246, 0.72);
    white-space: nowrap;
  }
  .hud-app {
    font-size: 11px;
    font-weight: 600;
    color: #e5e7eb;
    background: rgba(255, 255, 255, 0.09);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 999px;
    padding: 1px 8px;
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hud-app[hidden] {
    display: none;
  }
  .hud-timer {
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: rgba(243, 244, 246, 0.56);
    flex-shrink: 0;
  }
  .hud-summary {
    margin: 0 0 6px;
    font-size: 13.5px;
    font-weight: 600;
    line-height: 1.35;
    color: #ffffff;
    word-break: break-word;
  }
  .hud-target {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 6px;
    font-size: 11.5px;
    color: #cbd5e1;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 8px;
    padding: 4px 8px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hud-target[hidden] {
    display: none;
  }
  .hud-reason {
    margin: 0 0 11px;
    font-size: 12px;
    line-height: 1.4;
    color: rgba(226, 232, 240, 0.72);
    word-break: break-word;
  }
  .hud-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .hud-btn {
    appearance: none;
    border: 1px solid transparent;
    border-radius: 8px;
    padding: 6px 11px;
    font: 600 12px/1.2 inherit;
    cursor: pointer;
    transition: background-color 110ms ease, border-color 110ms ease, transform 80ms ease;
    white-space: nowrap;
  }
  .hud-btn:active {
    transform: translateY(0.5px);
  }
  .hud-btn-allow {
    background: #38bdf8;
    color: #082f49;
    flex: 1 1 auto;
  }
  .hud-btn-allow:hover {
    background: #7dd3fc;
  }
  .hud-btn-grant {
    background: rgba(56, 189, 248, 0.14);
    border-color: rgba(56, 189, 248, 0.36);
    color: #bae6fd;
    flex: 1 1 auto;
  }
  .hud-btn-grant:hover {
    background: rgba(56, 189, 248, 0.24);
    border-color: rgba(125, 211, 252, 0.55);
  }
  .hud-btn-grant[hidden] {
    display: none;
  }
  .hud-btn-deny {
    background: rgba(255, 255, 255, 0.08);
    border-color: rgba(255, 255, 255, 0.12);
    color: #e2e8f0;
  }
  .hud-btn-deny:hover {
    background: rgba(244, 63, 94, 0.2);
    border-color: rgba(251, 113, 133, 0.45);
    color: #ffe4e6;
  }
  .hud-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 9px;
    padding-top: 8px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    font-size: 11px;
    color: rgba(226, 232, 240, 0.5);
  }
  .hud-kill {
    appearance: none;
    background: transparent;
    border: 0;
    padding: 2px 5px;
    margin: -2px -5px;
    border-radius: 5px;
    color: rgba(251, 113, 133, 0.88);
    font: 600 11px/1.2 inherit;
    cursor: pointer;
  }
  .hud-kill:hover {
    background: rgba(251, 113, 133, 0.14);
    color: #fda4af;
  }
  .hud-progress {
    position: absolute;
    left: 14px;
    right: 14px;
    bottom: 0;
    height: 2px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    overflow: hidden;
  }
  .hud-progress-fill {
    height: 100%;
    width: 100%;
    background: linear-gradient(90deg, #38bdf8, #fb7185);
    transform-origin: left center;
    transform: scaleX(1);
  }
  #voice-hud {
    position: fixed;
    top: 14px;
    left: 50%;
    transform: translate3d(-50%, -8px, 0) scale(0.97);
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: min(560px, calc(100vw - 32px));
    padding: 8px 10px 8px 12px;
    border-radius: 999px;
    background: rgba(14, 17, 24, 0.92);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow:
      0 14px 36px rgba(0, 0, 0, 0.45),
      0 2px 8px rgba(0, 0, 0, 0.25),
      inset 0 1px 0 rgba(255, 255, 255, 0.08);
    color: #f8fafc;
    pointer-events: auto;
    opacity: 0;
    transition: opacity 160ms cubic-bezier(0.2, 0.8, 0.2, 1), transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
    will-change: transform, opacity;
  }
  #voice-hud.visible {
    opacity: 1;
    transform: translate3d(-50%, 0, 0) scale(1);
  }
  #voice-hud[hidden] {
    display: none;
  }
  .vh-orb-wrap {
    position: relative;
    width: 24px;
    height: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .vh-orb-ring {
    position: absolute;
    inset: -2px;
    border-radius: 50%;
    border: 2px solid rgba(52, 211, 153, 0.45);
    transform: scale(1);
    transition: transform 80ms linear, border-color 180ms ease;
  }
  .vh-orb {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: #34d399;
    box-shadow: 0 0 12px rgba(52, 211, 153, 0.8);
    transition: background 180ms ease, box-shadow 180ms ease, transform 80ms linear;
  }
  #voice-hud[data-phase="hearing"] .vh-orb {
    background: #22d3ee;
    box-shadow: 0 0 16px rgba(34, 211, 238, 0.95);
  }
  #voice-hud[data-phase="hearing"] .vh-orb-ring {
    border-color: rgba(34, 211, 238, 0.75);
  }
  #voice-hud[data-phase="thinking"] .vh-orb,
  #voice-hud[data-phase="transcribing"] .vh-orb {
    background: #818cf8;
    box-shadow: 0 0 14px rgba(129, 140, 248, 0.85);
  }
  #voice-hud[data-phase="thinking"] .vh-orb-ring,
  #voice-hud[data-phase="transcribing"] .vh-orb-ring {
    border-color: rgba(129, 140, 248, 0.55);
  }
  #voice-hud[data-phase="acting"] .vh-orb {
    background: #38bdf8;
    box-shadow: 0 0 16px rgba(56, 189, 248, 0.9);
  }
  #voice-hud[data-phase="speaking"] .vh-orb {
    background: #a78bfa;
    box-shadow: 0 0 16px rgba(167, 139, 250, 0.9);
  }
  #voice-hud[data-phase="awaiting_approval"] .vh-orb {
    background: #fbbf24;
    box-shadow: 0 0 16px rgba(251, 191, 36, 0.95);
  }
  #voice-hud[data-phase="awaiting_approval"] .vh-orb-ring {
    border-color: rgba(251, 191, 36, 0.7);
  }
  #voice-hud[data-phase="muted"] .vh-orb {
    background: #64748b;
    box-shadow: none;
  }
  #voice-hud[data-phase="muted"] .vh-orb-ring {
    border-color: rgba(100, 116, 139, 0.35);
  }
  #voice-hud[data-phase="error"] .vh-orb {
    background: #fb7185;
    box-shadow: 0 0 14px rgba(251, 113, 133, 0.85);
  }
  .vh-copy {
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: 1px;
  }
  .vh-title-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 600;
    line-height: 1.2;
    white-space: nowrap;
  }
  .vh-brand {
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: rgba(248, 250, 252, 0.62);
    font-size: 10.5px;
  }
  .vh-phase {
    color: #f8fafc;
  }
  .vh-sub {
    font-size: 11.5px;
    color: rgba(226, 232, 240, 0.72);
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .vh-sub[hidden] {
    display: none;
  }
  .vh-receipt {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 2px;
    font-size: 10.5px;
    font-weight: 500;
    color: #6ee7b7;
    background: rgba(16, 185, 129, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.28);
    border-radius: 999px;
    padding: 1px 8px;
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    align-self: flex-start;
  }
  .vh-receipt[hidden] {
    display: none;
  }
  .vh-meters {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 4px;
    flex-shrink: 0;
  }
  .vh-meter {
    display: flex;
    align-items: flex-end;
    gap: 2px;
    height: 16px;
  }
  .vh-bar {
    width: 2.5px;
    height: 4px;
    border-radius: 999px;
    transition: height 75ms ease-out, opacity 120ms ease-out;
  }
  .vh-meter-in .vh-bar {
    background: #34d399;
    opacity: 0.45;
  }
  .vh-meter-out .vh-bar {
    background: #a78bfa;
    opacity: 0.35;
  }
  .vh-controls {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-left: 4px;
    flex-shrink: 0;
  }
  .vh-btn {
    appearance: none;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.06);
    color: #e2e8f0;
    border-radius: 999px;
    padding: 4px 9px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.2;
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
    white-space: nowrap;
  }
  .vh-btn:hover {
    background: rgba(255, 255, 255, 0.14);
    color: #ffffff;
  }
  .vh-btn-stop {
    background: rgba(244, 63, 94, 0.18);
    border-color: rgba(251, 113, 133, 0.35);
    color: #fda4af;
  }
  .vh-btn-stop:hover {
    background: rgba(244, 63, 94, 0.32);
    color: #ffe4e6;
  }
</style>
</head>
<body>
  <canvas id="canvas"></canvas>
  <aside id="voice-hud" hidden data-phase="listening" aria-label="HALO Live Voice HUD">
    <div class="vh-orb-wrap">
      <span id="vh-orb-ring" class="vh-orb-ring"></span>
      <span id="vh-orb" class="vh-orb"></span>
    </div>
    <div class="vh-copy">
      <div class="vh-title-row">
        <span class="vh-brand">HALO</span>
        <span id="vh-phase" class="vh-phase">Listening…</span>
      </div>
      <div id="vh-sub" class="vh-sub" hidden></div>
      <div id="vh-receipt" class="vh-receipt" hidden></div>
    </div>
    <div class="vh-meters" aria-hidden="true">
      <div id="vh-meter-in" class="vh-meter vh-meter-in" title="Microphone input">
        <span class="vh-bar"></span>
        <span class="vh-bar"></span>
        <span class="vh-bar"></span>
      </div>
      <div id="vh-meter-out" class="vh-meter vh-meter-out" title="HALO voice output">
        <span class="vh-bar"></span>
        <span class="vh-bar"></span>
        <span class="vh-bar"></span>
      </div>
    </div>
    <div class="vh-controls">
      <button id="vh-mute" class="vh-btn" type="button">Mute</button>
      <button id="vh-settings" class="vh-btn" type="button">Settings</button>
      <button id="vh-stop" class="vh-btn vh-btn-stop" type="button">Stop (${shortcutHint})</button>
    </div>
  </aside>
  <section id="approval-hud" hidden aria-label="HALO Action Approval">
    <div class="hud-top">
      <div class="hud-badges">
        <span class="hud-dot"></span>
        <span class="hud-kicker">HALO</span>
        <span id="hud-app" class="hud-app" hidden></span>
      </div>
      <span id="hud-timer" class="hud-timer"></span>
    </div>
    <p id="hud-summary" class="hud-summary"></p>
    <div id="hud-target" class="hud-target" hidden></div>
    <p id="hud-reason" class="hud-reason"></p>
    <div class="hud-actions">
      <button id="btn-allow" class="hud-btn hud-btn-allow" type="button">Allow Once</button>
      <button id="btn-grant" class="hud-btn hud-btn-grant" type="button" hidden>Allow in App</button>
      <button id="btn-deny" class="hud-btn hud-btn-deny" type="button">Deny</button>
    </div>
    <div class="hud-footer">
      <span>No focus stolen</span>
      <button id="btn-kill" class="hud-kill" type="button">Stop (${shortcutHint})</button>
    </div>
    <div class="hud-progress"><div id="hud-progress-fill" class="hud-progress-fill"></div></div>
  </section>
<script>
(() => {
  const bridge = window.haloOverlay;
  if (!bridge) return;

  const canvas = document.getElementById("canvas");
  const ctx = canvas.getContext("2d");
  const voiceHud = document.getElementById("voice-hud");
  const vhOrbRing = document.getElementById("vh-orb-ring");
  const vhOrb = document.getElementById("vh-orb");
  const vhPhase = document.getElementById("vh-phase");
  const vhSub = document.getElementById("vh-sub");
  const vhReceipt = document.getElementById("vh-receipt");
  const vhMeterInBars = Array.from(document.querySelectorAll("#vh-meter-in .vh-bar"));
  const vhMeterOutBars = Array.from(document.querySelectorAll("#vh-meter-out .vh-bar"));
  const vhMute = document.getElementById("vh-mute");
  const vhSettings = document.getElementById("vh-settings");
  const vhStop = document.getElementById("vh-stop");
  const hud = document.getElementById("approval-hud");
  const hudApp = document.getElementById("hud-app");
  const hudTimer = document.getElementById("hud-timer");
  const hudSummary = document.getElementById("hud-summary");
  const hudTarget = document.getElementById("hud-target");
  const hudReason = document.getElementById("hud-reason");
  const hudProgressFill = document.getElementById("hud-progress-fill");
  const btnAllow = document.getElementById("btn-allow");
  const btnGrant = document.getElementById("btn-grant");
  const btnDeny = document.getElementById("btn-deny");
  const btnKill = document.getElementById("btn-kill");

  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let dpr = Math.max(1, window.devicePixelRatio || 1);

  function resizeCanvas() {
    vw = window.innerWidth;
    vh = window.innerHeight;
    dpr = Math.max(1, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(vw * dpr));
    canvas.height = Math.max(1, Math.round(vh * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (activeApproval) positionApprovalCard(activeApproval.targetPoint);
    scheduleFrame();
  }
  window.addEventListener("resize", resizeCanvas);

  // ── Drop of Ink Presence State ────────────────────────────────────────────
  const ink = {
    state: "idle",
    hasPosition: false,
    x: vw / 2,
    y: vh / 2,
    tx: vw / 2,
    ty: vh / 2,
    vx: 0,
    vy: 0,
    alpha: 0,
    targetAlpha: 0,
    label: "",
    pauseUntil: 0,
    stateEnteredAt: 0,
  };

  const ripples = [];
  const shapes = new Map();
  let activeApproval = null;
  let voiceHudVisible = false;
  let interactive = false;
  let rafId = 0;
  let lastFrameTs = 0;
  let approvalTimerId = 0;

  const VOICE_PHASE_LABELS = {
    starting: "Starting voice…",
    listening: "Listening — just speak",
    hearing: "Hearing you…",
    transcribing: "Understanding…",
    thinking: "Thinking…",
    acting: "Controlling Mac…",
    speaking: "Speaking…",
    awaiting_approval: "Needs approval · say Approve or Cancel",
    muted: "Muted",
    error: "Voice issue",
  };

  function setInteractive(next) {
    const clamped = Boolean(next) && (activeApproval !== null || voiceHudVisible);
    if (clamped === interactive) return;
    interactive = clamped;
    bridge.setInteractiveRegion(interactive);
  }

  function updateVoiceHud(event) {
    voiceHudVisible = Boolean(event.visible);
    if (!voiceHudVisible) {
      voiceHud.classList.remove("visible");
      voiceHud.hidden = true;
      setInteractive(false);
      return;
    }
    const phase = event.phase || "listening";
    voiceHud.dataset.phase = phase;
    vhPhase.textContent = VOICE_PHASE_LABELS[phase] || "Listening…";
    const subText = (event.detail || event.transcript || "").trim();
    if (subText) {
      vhSub.textContent = subText;
      vhSub.hidden = false;
    } else {
      vhSub.textContent = "";
      vhSub.hidden = true;
    }
    const receiptText = typeof event.receipt === "string" ? event.receipt.trim() : "";
    if (receiptText) {
      vhReceipt.textContent = receiptText;
      vhReceipt.hidden = false;
    } else {
      vhReceipt.textContent = "";
      vhReceipt.hidden = true;
    }
    const level = typeof event.level === "number" && Number.isFinite(event.level) ? Math.max(0, Math.min(1, event.level)) : 0;
    const outLevel = typeof event.outputLevel === "number" && Number.isFinite(event.outputLevel) ? Math.max(0, Math.min(1, event.outputLevel)) : 0;
    const ringScale = 1 + Math.max(level, outLevel * 0.85) * 0.65;
    const orbScale = 1 + Math.max(level, outLevel * 0.75) * 0.25;
    vhOrbRing.style.transform = "scale(" + ringScale.toFixed(3) + ")";
    vhOrb.style.transform = "scale(" + orbScale.toFixed(3) + ")";
    const barWeights = [0.68, 1.0, 0.78];
    for (let i = 0; i < vhMeterInBars.length; i += 1) {
      const h = 3 + Math.round(level * barWeights[i] * 13);
      vhMeterInBars[i].style.height = h + "px";
      vhMeterInBars[i].style.opacity = level > 0.04 ? "0.95" : "0.35";
    }
    for (let i = 0; i < vhMeterOutBars.length; i += 1) {
      const h = 3 + Math.round(outLevel * barWeights[i] * 13);
      vhMeterOutBars[i].style.height = h + "px";
      vhMeterOutBars[i].style.opacity = outLevel > 0.04 ? "0.95" : "0.28";
    }
    vhMute.textContent = event.muted ? "Unmute" : "Mute";
    if (voiceHud.hidden) {
      voiceHud.hidden = false;
      requestAnimationFrame(() => {
        if (voiceHudVisible) voiceHud.classList.add("visible");
      });
    } else {
      voiceHud.classList.add("visible");
    }
  }

  function clampCardPosition(point, cardW, cardH) {
    const margin = 16;
    const offset = 18;
    const maxX = Math.max(margin, vw - cardW - margin);
    const maxY = Math.max(margin, vh - cardH - margin);
    if (!point || typeof point.x !== "number" || typeof point.y !== "number") {
      return {
        x: Math.round(Math.min(maxX, Math.max(margin, (vw - cardW) / 2))),
        y: Math.round(Math.min(maxY, margin + 24)),
      };
    }
    let x = point.x + offset;
    if (x + cardW + margin > vw) {
      x = point.x - cardW - offset;
    }
    let y = point.y + offset;
    if (y + cardH + margin > vh) {
      y = point.y - cardH - offset;
    }
    return {
      x: Math.round(Math.min(maxX, Math.max(margin, x))),
      y: Math.round(Math.min(maxY, Math.max(margin, y))),
    };
  }

  function positionApprovalCard(targetPoint) {
    const rect = hud.getBoundingClientRect();
    const cardW = rect.width > 0 ? rect.width : 344;
    const cardH = rect.height > 0 ? rect.height : 196;
    const pos = clampCardPosition(targetPoint, cardW, cardH);
    hud.style.left = pos.x + "px";
    hud.style.top = pos.y + "px";
  }

  function clearApprovalTimer() {
    if (approvalTimerId) {
      clearInterval(approvalTimerId);
      approvalTimerId = 0;
    }
  }

  function updateApprovalCountdown() {
    if (!activeApproval) return;
    const now = Date.now();
    const total = Math.max(1000, activeApproval.expiresAt - activeApproval.createdAt);
    const remaining = Math.max(0, activeApproval.expiresAt - now);
    const seconds = Math.ceil(remaining / 1000);
    hudTimer.textContent = seconds > 0 ? seconds + "s" : "expired";
    hudProgressFill.style.transform = "scaleX(" + Math.max(0, Math.min(1, remaining / total)).toFixed(3) + ")";
    if (remaining <= 0) {
      hideApproval(activeApproval.id);
    }
  }

  function showApproval(approval) {
    activeApproval = approval;
    hudSummary.textContent = approval.summary || "Confirm desktop action";
    hudReason.textContent = approval.reason || "";
    if (approval.app) {
      hudApp.textContent = approval.app;
      hudApp.hidden = false;
    } else {
      hudApp.textContent = "";
      hudApp.hidden = true;
    }

    const targetParts = [];
    if (approval.targetRole) targetParts.push(approval.targetRole);
    if (approval.targetLabel) targetParts.push('"' + approval.targetLabel + '"');
    if (targetParts.length > 0) {
      hudTarget.textContent = targetParts.join(" · ");
      hudTarget.hidden = false;
    } else {
      hudTarget.textContent = "";
      hudTarget.hidden = true;
    }

    if (approval.grantable && approval.grantable.app) {
      btnGrant.textContent = "Allow in " + approval.grantable.app;
      btnGrant.hidden = false;
    } else {
      btnGrant.hidden = true;
    }

    hud.hidden = false;
    positionApprovalCard(approval.targetPoint);
    requestAnimationFrame(() => {
      if (activeApproval && activeApproval.id === approval.id) {
        hud.classList.add("visible");
      }
    });

    if (approval.targetPoint) {
      setInkTarget(approval.targetPoint.x, approval.targetPoint.y);
    }
    ink.state = "review";
    ink.targetAlpha = 1;
    ink.label = "Review";
    ink.stateEnteredAt = performance.now();

    clearApprovalTimer();
    updateApprovalCountdown();
    approvalTimerId = setInterval(updateApprovalCountdown, 250);
    scheduleFrame();
  }

  function hideApproval(id) {
    if (!activeApproval) return;
    if (id && activeApproval.id !== id) return;
    activeApproval = null;
    clearApprovalTimer();
    hud.classList.remove("visible");
    hud.hidden = true;
    setInteractive(false);
    if (ink.state === "review") {
      ink.state = "idle";
      ink.targetAlpha = 0;
      ink.label = "";
    }
    scheduleFrame();
  }

  function submitApproval(decision, grantForConversation) {
    if (!activeApproval) return;
    const id = activeApproval.id;
    hideApproval(id);
    bridge.sendApprovalDecision(
      grantForConversation !== undefined
        ? { id, decision, grantForConversation }
        : { id, decision },
    );
  }

  btnAllow.addEventListener("click", () => submitApproval("allow", false));
  btnGrant.addEventListener("click", () => submitApproval("allow", true));
  btnDeny.addEventListener("click", () => submitApproval("deny"));
  btnKill.addEventListener("click", () => {
    hideApproval();
    bridge.sendEmergencyKill();
  });

  vhMute.addEventListener("click", () => bridge.sendHudAction("toggle-mute"));
  vhSettings.addEventListener("click", () => bridge.sendHudAction("open-settings"));
  vhStop.addEventListener("click", () => {
    bridge.sendEmergencyKill();
    bridge.sendHudAction("disarm");
  });

  voiceHud.addEventListener("mouseenter", () => setInteractive(true));
  voiceHud.addEventListener("mouseleave", () => setInteractive(false));

  hud.addEventListener("mouseenter", () => setInteractive(true));
  hud.addEventListener("mouseleave", () => setInteractive(false));
  window.addEventListener("mousemove", (event) => {
    const pad = 2;
    let inside = false;
    if (activeApproval && !hud.hidden) {
      const r = hud.getBoundingClientRect();
      if (
        event.clientX >= r.left - pad &&
        event.clientX <= r.right + pad &&
        event.clientY >= r.top - pad &&
        event.clientY <= r.bottom + pad
      ) {
        inside = true;
      }
    }
    if (!inside && voiceHudVisible && !voiceHud.hidden) {
      const r = voiceHud.getBoundingClientRect();
      if (
        event.clientX >= r.left - pad &&
        event.clientX <= r.right + pad &&
        event.clientY >= r.top - pad &&
        event.clientY <= r.bottom + pad
      ) {
        inside = true;
      }
    }
    setInteractive(inside);
  });

  function setInkTarget(x, y) {
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
      return;
    }
    if (!ink.hasPosition) {
      ink.x = x;
      ink.y = y;
      ink.hasPosition = true;
    }
    ink.tx = x;
    ink.ty = y;
  }

  function pauseLabelFor(reason) {
    if (reason === "killed") return "Stopped";
    if (reason === "user_input") return "Paused · You have control";
    return "Disarmed";
  }

  function handleOverlayEvent(event) {
    const now = performance.now();
    switch (event.type) {
      case "ink.update": {
        if (typeof event.x === "number" && typeof event.y === "number") {
          setInkTarget(event.x, event.y);
        }
        ink.state = event.state;
        ink.stateEnteredAt = now;
        ink.pauseUntil = 0;
        ink.label = typeof event.label === "string" ? event.label : "";
        ink.targetAlpha = event.state === "idle" ? 0 : 1;
        if (event.state === "clicking" && ink.hasPosition) {
          ripples.push({ x: ink.tx, y: ink.ty, button: "left", startedAt: now, duration: 540 });
        }
        scheduleFrame();
        break;
      }
      case "ink.click": {
        setInkTarget(event.x, event.y);
        ink.state = "clicking";
        ink.stateEnteredAt = now;
        ink.pauseUntil = 0;
        ink.targetAlpha = 1;
        ripples.push({
          x: event.x,
          y: event.y,
          button: event.button || "left",
          startedAt: now,
          duration: 580,
        });
        scheduleFrame();
        break;
      }
      case "ink.pause": {
        if (event.reason === "killed" || event.reason === "disarmed") {
          hideApproval();
          shapes.clear();
        }
        ink.state = "paused";
        ink.stateEnteredAt = now;
        ink.label = pauseLabelFor(event.reason);
        ink.targetAlpha = 1;
        ink.pauseUntil = now + (event.reason === "killed" ? 1800 : 2200);
        scheduleFrame();
        break;
      }
      case "shape.add": {
        if (event.shape && typeof event.shape.id === "string") {
          const ttl = Math.max(250, Number(event.shape.ttlMs) || 3000);
          shapes.set(event.shape.id, {
            shape: event.shape,
            createdAt: now,
            expiresAt: now + ttl,
            fadeMs: Math.min(360, ttl * 0.25),
          });
          scheduleFrame();
        }
        break;
      }
      case "shape.clear": {
        shapes.clear();
        scheduleFrame();
        break;
      }
      case "approval.show": {
        if (event.approval) {
          showApproval(event.approval);
        }
        break;
      }
      case "approval.hide": {
        hideApproval(event.id);
        break;
      }
      case "hud.state": {
        updateVoiceHud(event);
        break;
      }
    }
  }

  // ── Drawing Helpers ───────────────────────────────────────────────────────
  function drawPill(text, x, y, alpha, accentColor) {
    if (!text || alpha <= 0.01) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
    const metrics = ctx.measureText(text);
    const padX = 9;
    const h = 23;
    const w = Math.ceil(metrics.width) + padX * 2 + (accentColor ? 10 : 0);
    const px = Math.min(vw - w - 10, Math.max(10, x));
    const py = Math.min(vh - h - 10, Math.max(10, y));
    const r = h / 2;

    ctx.beginPath();
    ctx.roundRect(px, py, w, h, r);
    ctx.fillStyle = "rgba(15, 17, 23, 0.88)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = 1;
    ctx.stroke();

    let textX = px + padX;
    if (accentColor) {
      ctx.beginPath();
      ctx.arc(px + padX + 3, py + h / 2, 3, 0, Math.PI * 2);
      ctx.fillStyle = accentColor;
      ctx.fill();
      textX += 10;
    }

    ctx.fillStyle = "#f8fafc";
    ctx.textBaseline = "middle";
    ctx.fillText(text, textX, py + h / 2 + 0.5);
    ctx.restore();
  }

  function stateAccent(state) {
    switch (state) {
      case "paused":
        return "#f59e0b";
      case "review":
        return "#fb7185";
      case "typing":
        return "#a78bfa";
      case "thinking":
        return "#818cf8";
      case "clicking":
        return "#38bdf8";
      default:
        return "#38bdf8";
    }
  }

  function drawInk(now) {
    if (ink.alpha <= 0.005 || !ink.hasPosition) return;
    const x = ink.x;
    const y = ink.y;
    const t = (now - ink.stateEnteredAt) / 1000;
    const accent = stateAccent(ink.state);

    ctx.save();
    ctx.globalAlpha = ink.alpha;

    // Soft atmospheric halo
    const baseRadius =
      ink.state === "thinking"
        ? 16 + Math.sin(t * 4.2) * 2.5
        : ink.state === "review"
          ? 18 + Math.sin(t * 5.2) * 3
          : ink.state === "paused"
            ? 15
            : 13;

    const glow = ctx.createRadialGradient(x, y, 2, x, y, baseRadius + 10);
    glow.addColorStop(0, accent + "55");
    glow.addColorStop(1, accent + "00");
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(x, y, baseRadius + 10, 0, Math.PI * 2);
    ctx.fill();

    // Outer state ring
    ctx.beginPath();
    if (ink.state === "thinking") {
      const start = t * 2.4;
      ctx.arc(x, y, baseRadius, start, start + Math.PI * 1.35);
      ctx.lineWidth = 2.2;
      ctx.lineCap = "round";
    } else {
      ctx.arc(x, y, baseRadius, 0, Math.PI * 2);
      ctx.lineWidth = ink.state === "review" || ink.state === "paused" ? 2.4 : 1.75;
    }
    ctx.strokeStyle = accent;
    ctx.stroke();

    // Inner obsidian ink droplet core
    ctx.beginPath();
    ctx.arc(x, y, 6.2, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(15, 17, 23, 0.94)";
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.stroke();

    // Typing caret indicator
    if (ink.state === "typing") {
      const caretAlpha = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * 7.5));
      ctx.save();
      ctx.globalAlpha = ink.alpha * caretAlpha;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.roundRect(x + 17, y - 8, 2.5, 16, 1.25);
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();

    if (ink.label) {
      drawPill(ink.label, x + 22, y - 12, ink.alpha, accent);
    }
  }

  function rippleColor(button) {
    if (button === "right") return "#f59e0b";
    if (button === "middle") return "#a78bfa";
    return "#38bdf8";
  }

  function drawRipples(now) {
    for (let i = ripples.length - 1; i >= 0; i--) {
      const r = ripples[i];
      const p = (now - r.startedAt) / r.duration;
      if (p >= 1) {
        ripples.splice(i, 1);
        continue;
      }
      const ease = 1 - Math.pow(1 - p, 3);
      const radius = 8 + ease * 34;
      const alpha = (1 - p) * 0.85;
      const color = rippleColor(r.button);

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1, 2.8 * (1 - p));
      ctx.beginPath();
      ctx.arc(r.x, r.y, radius, 0, Math.PI * 2);
      ctx.stroke();

      ctx.globalAlpha = alpha * 0.45;
      ctx.beginPath();
      ctx.arc(r.x, r.y, radius * 0.58, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawShapes(now) {
    const strokeAccent = "#38bdf8";
    const fillWash = "rgba(56, 189, 248, 0.12)";

    for (const [id, entry] of shapes.entries()) {
      const remaining = entry.expiresAt - now;
      if (remaining <= 0) {
        shapes.delete(id);
        continue;
      }
      const fadeIn = Math.min(1, (now - entry.createdAt) / 140);
      const fadeOut = remaining < entry.fadeMs ? remaining / entry.fadeMs : 1;
      const alpha = Math.max(0, Math.min(1, fadeIn * fadeOut));
      const s = entry.shape;

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = strokeAccent;
      ctx.fillStyle = fillWash;
      ctx.lineWidth = 2.4;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.shadowColor = "rgba(56, 189, 248, 0.4)";
      ctx.shadowBlur = 10;

      if (s.kind === "circle") {
        const radius = Math.max(4, s.radius);
        ctx.beginPath();
        ctx.arc(s.x, s.y, radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
        if (s.label) drawPill(s.label, s.x - 24, s.y - radius - 30, alpha, strokeAccent);
      } else if (s.kind === "rect") {
        const { x, y, w, h } = s.rect;
        const r = Math.min(10, Math.max(0, Math.min(w, h) / 4));
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, r);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
        if (s.label) drawPill(s.label, x, y - 29, alpha, strokeAccent);
      } else if (s.kind === "arrow") {
        const dx = s.to.x - s.from.x;
        const dy = s.to.y - s.from.y;
        const angle = Math.atan2(dy, dx);
        const head = 13;
        ctx.beginPath();
        ctx.moveTo(s.from.x, s.from.y);
        ctx.lineTo(s.to.x, s.to.y);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(s.to.x, s.to.y);
        ctx.lineTo(s.to.x - head * Math.cos(angle - Math.PI / 6), s.to.y - head * Math.sin(angle - Math.PI / 6));
        ctx.moveTo(s.to.x, s.to.y);
        ctx.lineTo(s.to.x - head * Math.cos(angle + Math.PI / 6), s.to.y - head * Math.sin(angle + Math.PI / 6));
        ctx.stroke();
        ctx.restore();
        if (s.label) {
          drawPill(s.label, (s.from.x + s.to.x) / 2 + 10, (s.from.y + s.to.y) / 2 - 14, alpha, strokeAccent);
        }
      } else if (s.kind === "text") {
        ctx.restore();
        drawPill(s.text, s.x, s.y, alpha, strokeAccent);
      } else if (s.kind === "stroke") {
        const pts = s.points || [];
        if (pts.length >= 2) {
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length - 1; i++) {
            const mx = (pts[i].x + pts[i + 1].x) / 2;
            const my = (pts[i].y + pts[i + 1].y) / 2;
            ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
          }
          const last = pts[pts.length - 1];
          ctx.lineTo(last.x, last.y);
          ctx.stroke();
          ctx.restore();
          if (s.label) drawPill(s.label, last.x + 10, last.y - 12, alpha, strokeAccent);
        } else {
          ctx.restore();
        }
      } else {
        ctx.restore();
      }
    }
  }

  function step(now) {
    rafId = 0;
    const dt = lastFrameTs ? Math.min(0.05, Math.max(0.001, (now - lastFrameTs) / 1000)) : 1 / 60;
    lastFrameTs = now;

    if (ink.pauseUntil > 0 && now >= ink.pauseUntil) {
      ink.pauseUntil = 0;
      ink.state = "idle";
      ink.targetAlpha = 0;
      ink.label = "";
    }

    // Spring physics for smooth Drop of Ink tracking
    const stiffness = 240;
    const damping = 26;
    const ax = (ink.tx - ink.x) * stiffness - ink.vx * damping;
    const ay = (ink.ty - ink.y) * stiffness - ink.vy * damping;
    ink.vx += ax * dt;
    ink.vy += ay * dt;
    ink.x += ink.vx * dt;
    ink.y += ink.vy * dt;

    // Snap when settled close to target
    const distSq = (ink.tx - ink.x) ** 2 + (ink.ty - ink.y) ** 2;
    const velSq = ink.vx ** 2 + ink.vy ** 2;
    const positionSettled = distSq < 0.04 && velSq < 0.04;
    if (positionSettled) {
      ink.x = ink.tx;
      ink.y = ink.ty;
      ink.vx = 0;
      ink.vy = 0;
    }

    // Alpha interpolation
    const alphaRate = ink.targetAlpha > ink.alpha ? 12 : 6;
    ink.alpha += (ink.targetAlpha - ink.alpha) * Math.min(1, alphaRate * dt);
    if (Math.abs(ink.targetAlpha - ink.alpha) < 0.004) {
      ink.alpha = ink.targetAlpha;
    }

    ctx.clearRect(0, 0, vw, vh);
    drawShapes(now);
    drawRipples(now);
    drawInk(now);

    const continuouslyAnimatingState =
      ink.alpha > 0.005 &&
      (ink.state === "thinking" ||
        ink.state === "typing" ||
        ink.state === "review" ||
        ink.pauseUntil > 0);
    const needsAnotherFrame =
      !positionSettled ||
      ink.alpha !== ink.targetAlpha ||
      continuouslyAnimatingState ||
      ripples.length > 0 ||
      shapes.size > 0;

    if (needsAnotherFrame) {
      rafId = requestAnimationFrame(step);
    } else {
      lastFrameTs = 0;
    }
  }

  function scheduleFrame() {
    if (!rafId) {
      rafId = requestAnimationFrame(step);
    }
  }

  resizeCanvas();
  bridge.onOverlayEvent(handleOverlayEvent);
})();
</script>
</body>
</html>`;
}

export function buildHaloOverlayDataUrl(options?: HaloOverlayHtmlOptions): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildHaloOverlayHtml(options))}`;
}
