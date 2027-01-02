/**
 * 100% offline, searchable guides and how-to manuals catalog embedded directly
 * in Alstead Workshop (Desktop, Web, and Mobile). Zero network requests.
 *
 * @module shared/offlineGuides
 */

export type OfflineGuideCategory =
  | "getting-started"
  | "local-models"
  | "security"
  | "workflows"
  | "appearance"
  | "remote-mobile"
  | "troubleshooting";

export interface OfflineGuideCategoryOption {
  readonly id: OfflineGuideCategory;
  readonly label: string;
}

export const OFFLINE_GUIDE_CATEGORIES: readonly OfflineGuideCategoryOption[] = [
  { id: "getting-started", label: "Getting Started" },
  { id: "local-models", label: "Local Models" },
  { id: "security", label: "Security" },
  { id: "workflows", label: "Workflows" },
  { id: "appearance", label: "Appearance" },
  { id: "remote-mobile", label: "Remote & Mobile" },
  { id: "troubleshooting", label: "Troubleshooting" },
];

export const OFFLINE_GUIDE_CATEGORY_LABELS: Readonly<Record<OfflineGuideCategory, string>> = {
  "getting-started": "Getting Started",
  "local-models": "Local Models",
  security: "Security",
  workflows: "Workflows",
  appearance: "Appearance",
  "remote-mobile": "Remote & Mobile",
  troubleshooting: "Troubleshooting",
};

export interface OfflineGuideEntry {
  readonly id: string;
  readonly title: string;
  readonly category: OfflineGuideCategory;
  readonly summary: string;
  readonly keywords: readonly string[];
  readonly steps: readonly string[];
  readonly tips?: readonly string[];
}

export const OFFLINE_GUIDES: readonly OfflineGuideEntry[] = [
  {
    id: "quick-start-workspace-tour",
    title: "Quick Start & Workspace Tour",
    category: "getting-started",
    summary:
      "Start using Alstead Workshop with zero mandatory account: add local folders or Git repositories, open threads, and inspect diffs locally.",
    keywords: [
      "onboarding",
      "workspace",
      "no account",
      "zero account",
      "project",
      "folder",
      "repository",
      "repo",
      "git",
      "worktree",
      "thread",
      "sidebar",
      "getting started",
    ],
    steps: [
      "Launch Alstead Workshop — no cloud sign-in or mandatory account is required to work locally.",
      "Add a project folder or Git repository from the left sidebar using the Add Project button.",
      "Pick a local model runtime (such as Ollama, LM Studio, or llama.cpp) or connect an optional cloud coding provider in Settings > Providers.",
      "Start a new thread in your project. Choose between working directly in the checkout or isolating changes in a dedicated Git worktree.",
      "Review live diffs, terminal output, and approval prompts directly inside the thread before committing or merging.",
    ],
    tips: [
      "All threads, project metadata, and settings are stored locally on your machine in SQLite.",
      "You can run Workshop completely air-gapped once a local inference runtime and model are installed.",
    ],
  },
  {
    id: "local-models-jev-switching",
    title: "Local Models & JEV Task-Aware Auto-Switching",
    category: "local-models",
    summary:
      "Route prompts automatically across Quick, Code, Deep, and Vision lanes with the 6-Domain Stakes Guard and $0 Auto-Tuner.",
    keywords: [
      "jev",
      "auto-switch",
      "routing",
      "quick lane",
      "code lane",
      "deep lane",
      "vision lane",
      "frontier",
      "stakes guard",
      "auto-tuner",
      "ollama",
      "lm studio",
      "llama.cpp",
      "local compute",
      "mlx",
    ],
    steps: [
      "Open Settings > Local models and detect or add your local inference server (loopback endpoints like Ollama, LM Studio, or MLX).",
      "Assign models to the four JEV lanes: Quick (fast summaries & triage), Code (editing & refactors), Deep (architecture & complex reasoning), and Vision (screenshots & UI inspection).",
      "Enable JEV Task-Aware Auto-Switching so Workshop selects the right lane per turn without manually swapping models.",
      "Keep the 6-Domain Stakes Guard enabled: a deterministic (<1ms) lexical tripwire escalates medical, safety, legal, financial, security, and irreversible-operation prompts out of the Quick lane into Deep.",
      "Use the $0 Auto-Tuner to benchmark local throughput and automatically prefer fast, reliable local weights before falling back.",
    ],
    tips: [
      "Stakes Guard only records matched category labels — it never logs or transmits your prompt text.",
      "You can override the selected lane for any single turn directly from the composer model picker.",
    ],
  },
  {
    id: "vram-memory-unload",
    title: "VRAM & Unified Memory Telemetry + 1-Click Unload",
    category: "local-models",
    summary:
      "Monitor live Apple Silicon Metal unified memory and NVIDIA CUDA VRAM usage, and free memory instantly with 1-Click Unload.",
    keywords: [
      "vram",
      "gpu",
      "unified memory",
      "apple silicon",
      "metal",
      "nvidia",
      "cuda",
      "unload",
      "memory pressure",
      "oom",
      "model contention",
      "telemetry",
      "ram",
    ],
    steps: [
      "Check the Local Compute status bar to inspect real-time GPU VRAM (NVIDIA CUDA) or Unified Memory (Apple Silicon Metal) utilization.",
      "Review which local models are currently resident in memory before launching a larger Deep or Vision model.",
      "Click Unload next to any loaded model — or use 1-Click Unload All — to immediately evict idle weights from VRAM.",
      "When running heavy builds, Docker containers, or local test suites alongside inference, unload large models first to avoid swap thrashing and model contention.",
    ],
    tips: [
      "Avoid loading two large 30B+ models simultaneously on unified memory machines; let JEV auto-switch and unload idle models cleanly.",
      "All hardware telemetry is read locally from your host OS and GPU drivers — nothing leaves your device.",
    ],
  },
  {
    id: "security-scan-precommit-patchline",
    title: "Security Scan, Pre-Commit Gate, Watchlist & Patchline Advisories",
    category: "security",
    summary:
      "Catch accidental secrets, risky agent instructions, custom watched terms, and vulnerable dependencies before code leaves your machine.",
    keywords: [
      "security",
      "security scan",
      "pre-commit",
      "pre-commit gate",
      "secrets",
      "credentials",
      "api keys",
      "watchlist",
      "custom keyword",
      "patchline",
      "advisories",
      "cve",
      "kev",
      "vulnerability",
      "hardening",
    ],
    steps: [
      "Open the Security Scan panel for your repository to run a deterministic local scan for hardcoded secrets, workflow issues, and risky instruction files.",
      'Enable the Pre-Commit Gate to block Workshop UI commits automatically whenever critical or high-severity findings are detected across working-tree changes (`scope: "changes"`). Note: this guards commits initiated in Workshop rather than direct CLI `git commit` commands.',
      "Add internal project codenames, private domains, or sensitive identifiers to the Custom Keyword Watchlist so they are flagged alongside built-in secret rules.",
      "Review Patchline Advisories to match declared npm and PyPI packages against known security advisories and KEV urgency signals, with one-click fix prompts.",
      "Triage false positives safely by reviewing the file path and fingerprint rather than disabling the entire gate.",
    ],
    tips: [
      "Static secret scanning and watchlist checks run 100% locally with zero network access.",
      "Keep test fixtures realistic without real key shapes, or place synthetic values in dedicated test directories.",
    ],
  },
  {
    id: "morning-brief-nightly-dreaming",
    title: "Morning Desk Brief & Nightly Dreaming",
    category: "workflows",
    summary:
      "Wake up to a concise summary of active repos, overnight progress, and open threads synthesized locally for $0 with automatic model unload.",
    keywords: [
      "morning brief",
      "morning desk brief",
      "nightly dreaming",
      "dreaming",
      "overnight",
      "synthesis",
      "loopback",
      "zero cost",
      "$0",
      "auto-unload",
      "active repos",
      "summary",
      "digest",
    ],
    steps: [
      "Configure Nightly Dreaming and Morning Desk Brief in Settings to track your active repositories and recent thread activity.",
      "Point background synthesis at a local loopback model so overnight summaries run at $0 API cost and stay private on your machine.",
      "Enable auto-unload after synthesis so the local model releases VRAM/Unified Memory as soon as your brief finishes generating.",
      "Open your Morning Desk Brief when you start the day to review uncommitted work, active branches, and suggested next actions across repos.",
    ],
    tips: [
      "Background activity respects host lock, battery saver, and low-power policies configured under Settings > Background Activity.",
      "If your local server is offline overnight, Workshop skips synthesis gracefully without failing or silently switching to a paid cloud model when local-only fallback is selected.",
    ],
  },
  {
    id: "quick-runs-effort-shortcuts",
    title: "Quick Runs, Reasoning Effort & Keyboard Shortcuts",
    category: "workflows",
    summary:
      "Move faster with the streamlined composer reasoning dropdown, single-turn Quick Runs, and essential keyboard shortcuts.",
    keywords: [
      "quick runs",
      "effort",
      "reasoning",
      "dropdown",
      "quick",
      "think",
      "deep",
      "keyboard",
      "shortcuts",
      "keybindings",
      "cmd+k",
      "ctrl+k",
      "escape",
      "stop",
      "command palette",
      "composer",
    ],
    steps: [
      "Press Cmd+K (macOS) or Ctrl+K (Windows/Linux) anywhere to open the Command Palette and jump to threads, projects, or settings.",
      "Choose your reasoning depth directly from the composer's reasoning effort dropdown (e.g., Low, Medium, High) when supported by the selected model.",
      "Use Quick Runs for fast, lightweight one-off prompts or repo checks without cluttering long-running project threads.",
      "Press Escape while an agent is actively generating (when no dialog or popover is open) to interrupt and stop the turn immediately.",
      "Inspect and customize every shortcut under Settings > Keybindings, including your preferred Send shortcut (Enter vs Cmd/Ctrl+Enter).",
    ],
    tips: [
      "Pair the reasoning dropdown with JEV Auto-Switching so fast prompts stay on lightweight local models while complex prompts route to Deep.",
      "You can queue follow-up instructions while a turn is running or choose immediate interrupt behavior in Composer settings.",
    ],
  },
  {
    id: "appearance-themes-glass-backgrounds",
    title: "Appearance, Frosted-Glass Themes, Custom Backgrounds & Colors",
    category: "appearance",
    summary:
      "Personalize Workshop with light/dark sync, frosted-glass opacity, custom background scenes, theme mixes, and custom color palettes.",
    keywords: [
      "appearance",
      "theme",
      "themes",
      "frosted glass",
      "glass opacity",
      "backdrop",
      "custom background",
      "wallpaper",
      "custom colors",
      "palette",
      "dark mode",
      "light mode",
      "contrast",
      "fonts",
      "typography",
    ],
    steps: [
      "Open Settings > Appearance to pick a built-in theme, follow your operating system light/dark mode, or mix separate light and dark theme halves.",
      "Adjust Glass Opacity and Appearance Contrast sliders to tune frosted-glass translucency and text legibility to match your display.",
      "Pick a Background Scene or custom background image, then balance Background Dim and Panel Opacity so code and diffs stay effortless to read.",
      "Create or edit a Custom Theme to tailor accent, surface, and diff colors, and customize interface, prompt, code, and terminal font stacks independently.",
    ],
    tips: [
      "If glass translucency feels busy behind dense diffs, raise Panel Opacity or increase Background Dim without removing your scene.",
      "Use Restore Defaults at any time to cleanly reset customized appearance preferences.",
    ],
  },
  {
    id: "scheduled-tasks-precheck-gates",
    title: "Scheduled Tasks & 0-Token Pre-Check Gate Scripts",
    category: "workflows",
    summary:
      "Automate recurring repo checks on fixed time-of-day or repeating interval schedules (plus webhooks) and save 100% of tokens when nothing changed using Pre-Check Gate scripts.",
    keywords: [
      "scheduled tasks",
      "fixed time",
      "interval",
      "webhook",
      "automation",
      "pre-check",
      "gate script",
      "0-token",
      "zero token",
      "shell script",
      "recurring",
      "schedule",
      "poll",
      "exit code",
      "gate skipped",
    ],
    steps: [
      "Open Settings > Scheduled Tasks and create a new task bound to a specific project and schedule (fixed time-of-day on chosen weekdays, repeating interval, or incoming webhook).",
      "Write a focused task prompt describing what the agent should inspect, test, or summarize when the run triggers.",
      "For scheduled runs, add a 0-Token Pre-Check Gate script (for example, checking `git status`, new commits, failing tests, or an outdated lockfile). Gate scripts execute via the host shell (`bash` on macOS/Linux, `cmd` on Windows) outside thread permission mode and require the `terminal:operate` scope.",
      "Have the gate script exit with code 0 when work is needed, or any non-zero exit code when nothing changed — Workshop marks the task `gate skipped`, skips launching the model, and spends 0 tokens.",
      "Monitor each task's latest run status (`succeeded`, `gate skipped`, `failed`, or `running`) and next scheduled run time inside Settings > Scheduled Tasks or the thread's Automations panel.",
    ],
    tips: [
      "Keep pre-check scripts fast, read-only, and deterministic so they run cleanly in seconds with zero side effects.",
      "Combine pre-check gates with local models for completely free continuous repository hygiene.",
    ],
  },
  {
    id: "remote-mobile-watch-connections",
    title: "Connecting Phone & Watch (LAN, Tailscale, Self-Hosted Relay & Anywhere)",
    category: "remote-mobile",
    summary:
      "Pair Alstead Mobile or Watch with your desktop host over local Wi-Fi LAN, Tailscale, self-hosted Cloudflare infra/relay, or optional Alstead Anywhere.",
    keywords: [
      "mobile",
      "phone",
      "ios",
      "android",
      "watch",
      "remote",
      "lan",
      "wifi",
      "tailscale",
      "vpn",
      "cloudflare",
      "infra/relay",
      "self-hosted",
      "alstead anywhere",
      "qr code",
      "pairing",
    ],
    steps: [
      "Start Alstead Workshop on your host computer and open Settings > Connections / Remote Access to display your pairing QR code.",
      "For same-network speed with zero cloud hops, connect over local LAN Wi-Fi by scanning the QR code from Alstead Mobile.",
      "For private remote access away from home, connect both devices to your Tailscale tailnet and pair using your host's Tailscale address.",
      "To run your own internet relay without third-party hosting, deploy the included Cloudflare Worker relay from `infra/relay` and point your host and phone at your worker URL.",
      "Alternatively, enable optional Alstead Anywhere managed relay for zero-config remote access from phone or Watch when traveling.",
    ],
    tips: [
      "All remote sessions use end-to-end signed pairing credentials; you can revoke any paired device immediately from the host.",
      "When your phone returns to the same Wi-Fi network, prefer LAN or Tailscale for the lowest terminal and diff latency.",
    ],
  },
  {
    id: "live-preview-self-healing",
    title: "Live Preview & Self-Healing Preview Error Bridge",
    category: "workflows",
    summary:
      "Preview running web apps right inside Workshop with responsive viewports and automatic runtime error forwarding back to your thread.",
    keywords: [
      "live preview",
      "preview",
      "browser",
      "floating preview",
      "viewport",
      "self-healing",
      "error bridge",
      "console error",
      "runtime error",
      "hot reload",
      "dev server",
      "frontend",
    ],
    steps: [
      "Start your project's dev server from a Workshop terminal or project script so the local preview URL is active.",
      "Open Live Preview in the thread workspace to inspect your running app side-by-side without switching browser windows.",
      "Switch viewport presets (mobile, tablet, desktop), zoom level, or light/dark appearance from the preview toolbar to verify responsive layouts.",
      "When a runtime exception, failed render, or console error occurs in the preview, the Self-Healing Preview Error Bridge captures the structured stack trace and context.",
      "Send the captured preview error straight into the active coding thread so the agent can diagnose and patch the bug immediately.",
    ],
    tips: [
      "Configure default preview viewport, zoom, and floating preview preferences under Settings > Browser & Preview.",
      "Keep Agent Browser Access enabled only for projects where you want the agent to inspect live DOM state and screenshots.",
    ],
  },
  {
    id: "troubleshooting-privacy-faq",
    title: "Troubleshooting & Privacy FAQ",
    category: "troubleshooting",
    summary:
      "Understand Workshop's zero-telemetry privacy model, local SQLite state, tool allowlists, offline operation, and quick fixes for common issues.",
    keywords: [
      "troubleshooting",
      "privacy",
      "faq",
      "telemetry",
      "zero telemetry",
      "sqlite",
      "database",
      "allowlist",
      "approvals",
      "offline",
      "air-gapped",
      "diagnostics",
      "logs",
      "reset",
      "connection",
    ],
    steps: [
      "Privacy & telemetry: Alstead Workshop collects zero mandatory product telemetry. Your prompts, diffs, and thread history remain in local SQLite storage on your host machine.",
      "100% offline operation: Point Providers and Text Generation to local loopback models, disable update checks if desired, and use these built-in Offline Guides with no internet connection.",
      "Tool approvals & allowlists: Review and tighten command or write allowlists in Settings so risky shell commands always prompt for confirmation.",
      "Diagnosing stuck servers or slow threads: Open Settings > Diagnostics to inspect running processes, resource usage, provider health, and recent logs.",
      "Recovering a disconnected mobile or web client: Verify the host computer is awake, confirm LAN/Tailscale/relay reachability, and re-scan the pairing QR code if tokens were rotated.",
    ],
    tips: [
      "If a local model stops responding, check VRAM pressure and try 1-Click Unload before restarting your inference runtime.",
      "Back up your local SQLite state directory before making manual changes to host data files.",
    ],
  },
  {
    id: "persistent-mode-alpha",
    title: "Persistent Mode (ALPHA — Autonomous Multi-Iteration Runs)",
    category: "workflows",
    summary:
      "Run durable, crash-recoverable local-first autonomous research and development sessions directly from the main composer.",
    keywords: [
      "persistent mode",
      "persistent",
      "alpha",
      "autonomous",
      "overnight",
      "sqlite",
      "recovery",
      "checkpoint",
      "verifier",
      "shell verifier",
      "worktree",
      "report.md",
      "deliverables",
    ],
    steps: [
      "Ensure a local inference server is registered and enabled under Settings > Local models (Persistent Mode enforces explicit server pinning and blocks silent cloud fallback).",
      "Toggle Persistent (ALPHA) inside the main chat composer, pick your registered server and model from the dropdowns, and set runtime, iteration, and verification options.",
      "Send your objective to start durable multi-iteration execution backed by SQLite leases, context compaction, stagnation detection, and automatic restart recovery.",
      "Pause, steer, resume, or cancel at any time — completed deliverables (`REPORT.md`, `EXECUTION_SUMMARY.md`, `CHANGES.diff`) open inline right from the composer bar.",
      "For software tasks, opt into Shell Verification to run protected acceptance and regression checks inside an isolated Git worktree without touching your main branch.",
    ],
    tips: [
      "Non-destructive `artifact_append` and `artifact_patch` tools preserve `.revisions/` backups automatically so iterative edits never erase prior progress.",
      "Use the Balanced or Overnight resource profiles to protect battery, thermals, and interactive memory headroom during long runs.",
    ],
  },
  {
    id: "halo-desktop-control-voice",
    title: "HALO Hands-Free Desktop Control & Kokoro-82M Neural Voice",
    category: "workflows",
    summary:
      "Control macOS and Windows apps hands-free across any AI provider using HALO's 21 MCP tools, Dual-Model Visual Grounder, NOCA safety guardrails, and bundled offline Kokoro-82M neural voices.",
    keywords: [
      "halo",
      "desktop control",
      "skydive",
      "voice",
      "kokoro",
      "tts",
      "hands-free",
      "noca",
      "grounder",
      "set-of-mark",
      "macos",
      "windows",
      "accessibility",
      "ui automation",
      "emergency stop",
    ],
    steps: [
      "On macOS, grant Accessibility and Screen Recording permissions when prompted; on Windows 11, HALO uses the bundled native Windows UI Automation helper (`alstead-halo-hands.exe`) with no macOS permissions required. Click the HALO icon in the bottom utility bar to arm HALO and launch the non-focus-stealing Skydive Voice HUD.",
      "Open `/halo` to choose your Decision Model (any configured cloud or local provider), optional local Dual-Model Visual Grounder, autonomy mode (`Hands-Free`, `Balanced`, or `Strict`), and bundled Kokoro-82M offline studio voice.",
      "Speak naturally to inspect or drive desktop and browser apps via HALO's Set-of-Mark Accessibility/UI Automation + DOM fusion while NOCA anti-drift and credential/incognito privacy shields stay enforced.",
      "Press Cmd+Shift+Esc on macOS or Ctrl+Alt+Esc on Windows (or double-Esc, or say 'Stop HALO') at any moment for an immediate global emergency stop that halts both the native helper and active provider run.",
    ],
    tips: [
      "HALO desktop control and the bundled Kokoro-82M neural voice pack are supported natively on macOS and Windows 11; Linux hosts display clear platform status without partial/unsafe hooks.",
      "Add sensitive apps (banking, password managers) to Custom Hands-Off Apps in `/halo` so HALO refuses to inspect or click inside them.",
    ],
  },
  {
    id: "cowork-team-agents",
    title: "Co-Work & Team Agents (L0–L4 Access Ladder & Guest Worktrees)",
    category: "security",
    summary:
      "Collaborate safely with teammates' agents using opt-in L0–L4 permissions, isolated guest Git worktrees, outbound secret scrubbing, and instant Freeze/Revoke.",
    keywords: [
      "cowork",
      "co-work",
      "team agents",
      "l0",
      "l1",
      "l2",
      "l3",
      "l4",
      "guest worktree",
      "freeze",
      "revoke",
      "a2a",
      "agent card",
      "concierge",
      "rbac",
    ],
    steps: [
      "Open Settings > Co-Work (defaults to `L0 Off` on every install) and choose an explicit access tier per project from `L1` (Published Summary) up to `L3` (Isolated Guest Worktrees) or `L4` (typed confirmation).",
      "Create a server-bound guest session for a collaborator's agent — guest changes are confined to `.alstead/guest-worktrees/` on `cowork/<owner>/<slug>` branches with automatic `Alstead-Agent:` Git attribution trailers.",
      "Review agent-to-agent escalations and Teamwork summaries inside your Morning Desk Brief while outbound secret, private-network IP, and Custom Watchlist scrubbing runs unconditionally.",
      "Use Freeze (instant read-only lock) or Revoke (hard lockout + automatic guest worktree removal) at any time from Settings > Co-Work.",
    ],
    tips: [
      "Co-Work management RPCs require host-owner authorization so guest principals cannot mint replacement sessions or escalate privileges.",
      "Unauthenticated requests to `/.well-known/agent-card.json` return `401`, and `L0 Off` projects return `404`.",
    ],
  },
];

function tokenize(text: string): readonly string[] {
  return text
    .toLowerCase()
    .trim()
    .split(/[\s,]+/)
    .map((token) => token.replace(/^[^\p{L}\p{N}$/+.-]+|[^\p{L}\p{N}$/+.-]+$/gu, ""))
    .filter((token) => token.length > 0);
}

function splitWords(text: string): readonly string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9$+-]+/)
    .filter((word) => word.length > 0);
}

function scoreGuide(
  entry: OfflineGuideEntry,
  normalizedQuery: string,
  tokens: readonly string[],
): number {
  const titleLower = entry.title.toLowerCase();
  const titleWords = splitWords(entry.title);
  const summaryLower = entry.summary.toLowerCase();
  const keywordsLower = entry.keywords.map((keyword) => keyword.toLowerCase());
  const categoryLabelLower = OFFLINE_GUIDE_CATEGORY_LABELS[entry.category].toLowerCase();
  const categoryIdLower = entry.category.toLowerCase();
  const stepsLower = entry.steps.map((step) => step.toLowerCase());
  const tipsLower = (entry.tips ?? []).map((tip) => tip.toLowerCase());

  let score = 0;

  for (const token of tokens) {
    let tokenScore = 0;

    if (titleWords.includes(token)) {
      tokenScore += 30;
    } else if (titleLower.includes(token)) {
      tokenScore += 20;
    }

    if (keywordsLower.some((keyword) => keyword === token)) {
      tokenScore += 24;
    } else if (keywordsLower.some((keyword) => keyword.includes(token))) {
      tokenScore += 15;
    }

    if (categoryLabelLower.includes(token) || categoryIdLower.includes(token)) {
      tokenScore += 14;
    }

    if (summaryLower.includes(token)) {
      tokenScore += 10;
    }

    const stepMatchCount = stepsLower.filter((step) => step.includes(token)).length;
    if (stepMatchCount > 0) {
      tokenScore += 6 + Math.min(stepMatchCount - 1, 2) * 2;
    }

    if (tipsLower.some((tip) => tip.includes(token))) {
      tokenScore += 4;
    }

    // Require every search token to match at least one field.
    if (tokenScore === 0) {
      return 0;
    }

    score += tokenScore;
  }

  if (normalizedQuery.length > 0) {
    if (titleLower.includes(normalizedQuery)) {
      score += 80;
    } else if (keywordsLower.some((keyword) => keyword.includes(normalizedQuery))) {
      score += 40;
    } else if (summaryLower.includes(normalizedQuery)) {
      score += 25;
    }
  }

  return score;
}

/**
 * Search and filter offline guides completely locally with tokenized
 * case-insensitive scoring across title, summary, keywords, steps, and tips.
 */
export function searchOfflineGuides(
  query: string,
  category?: OfflineGuideCategory | "all",
): readonly OfflineGuideEntry[] {
  const categoryFiltered =
    category && category !== "all"
      ? OFFLINE_GUIDES.filter((entry) => entry.category === category)
      : OFFLINE_GUIDES;

  const normalizedQuery = query.trim().toLowerCase();
  const tokens = tokenize(normalizedQuery);
  if (tokens.length === 0) {
    return categoryFiltered;
  }

  const scored = categoryFiltered
    .map((entry, index) => ({
      entry,
      index,
      score: scoreGuide(entry, normalizedQuery, tokens),
    }))
    .filter((item) => item.score > 0);

  return [...scored]
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((item) => item.entry);
}
