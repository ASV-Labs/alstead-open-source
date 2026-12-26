// @effect-diagnostics nodeBuiltinImport:off - The brand leak scan reads workspace manifests and built bundles on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

/**
 * Automated brand leak gate for Alstead Workshop.
 *
 * Ensures upstream `@t3tools/*` workspace names, legacy sidecar names, telemetry identifiers,
 * internal DOM/MIME strings, internal child-process env vars, and `t3code:`/`t3code.` storage
 * keys cannot sneak back into source files or compiled production bundles.
 */

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");

const MANIFEST_PATHS = [
  "package.json",
  "apps/desktop/package.json",
  "apps/server/package.json",
  "apps/web/package.json",
  "apps/mobile/package.json",
  "scripts/package.json",
  "evals/package.json",
  ...NodeFS.readdirSync(NodePath.join(REPO_ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => NodePath.join("packages", entry.name, "package.json"))
    .filter((rel) => NodeFS.existsSync(NodePath.join(REPO_ROOT, rel))),
];

interface LeakRule {
  readonly name: string;
  readonly pattern: RegExp;
  /** Repo-relative paths (or prefixes) explicitly exempt for backwards-compatible persistence. */
  readonly allowFiles?: ReadonlyArray<string>;
}

const DISALLOWED_BUNDLE_RULES: ReadonlyArray<LeakRule> = [
  {
    name: "legacy @t3tools / @t3code workspace scope or D-Bus namespace",
    pattern: /@t3tools\/|@t3code\/|\bt3tools\b|com\.t3tools\./i,
  },
  { name: "legacy resource monitor binary name", pattern: /t3-resource-monitor/i },
  {
    name: "legacy built-in MCP server or client identifier",
    pattern: /\bt3-code\b|\bt3_code\b|mcp__t3[-_]code__/i,
  },
  {
    name: "legacy MCP tool name, XML tag, cookie, or metric",
    pattern:
      /(?:^|__|[^A-Za-z0-9_])t3_(?:attachment|environment|pending_request|preview|project|queue|thread|workflow|worktree|code_instructions|code_orchestration|code_runtime|code_tools|context|session|dev_session|rpc_|orchestration_|provider_|git_|capture_|runtime_ready)\w*\b/,
  },
  {
    name: "legacy thread-link or internal UI prefix",
    pattern:
      /\bt3-thread\b|t3-file-icon-|t3-tree-icon-loading|t3-assistant-citation|t3-speech-reply/i,
  },
  {
    name: "legacy theme identifier or project file name",
    pattern: /["'`](?:t3-chat(?:-dark)?|t3-grove|t3-ocean|t3-ember|t3-iris|t3\.json)["'`]/,
  },
  {
    name: "legacy telemetry/service/runtime identifiers",
    pattern:
      /t3code-(?:server|desktop|web|preview|cookie-import|agents|wsl|claude-title)|"service\.namespace"\s*:\s*"t3code"|"user-agent"\s*:\s*"t3code"|t3codeWebAuthn|t3codeCommitHash|\.t3code\b|t3-runtime|run-t3\.sh/i,
  },
  {
    name: "legacy internal DOM attributes, MIME types, and CLI flags",
    pattern:
      /application\/x-t3code-|application\/x-t3-context-fragment|data-t3code-|--t3code-preview-passkey-bridge|t3code-pierre-file-icon-sprite|t3code_no_provider|refs\/t3code\//i,
  },
  {
    name: "legacy T3CODE_* or internal T3_* env vars",
    pattern:
      /\bT3CODE_[A-Z0-9_]+\b|\b(?:T3_ACP_MCP_AUTHORIZATION|T3_ACP_MCP_ENDPOINT|T3_ACP_MCP_NODE|T3_ACP_CGROUP_WRAPPER|T3_MCP_URL|T3_MCP_BEARER_TOKEN|T3_GATEWAY_URL|T3_GATEWAY_TOKEN|T3_GATEWAY_PROVIDER|T3_GATEWAY_MODELS|T3_PI_MCP_EXTENSION_PATH|T3_PI_TOOL_PROFILE|T3_PI_RUNTIME_MODE)\b/,
  },
];

const ALLOWED_WEB_STORAGE_DB_NAMES = new Set<string>();

function walkFiles(dir: string, exts: ReadonlySet<string>): string[] {
  if (!NodeFS.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      out.push(...walkFiles(full, exts));
    } else if (exts.has(NodePath.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

describe("Alstead brand leak gate", () => {
  it("uses @alstead/* package names across all workspace manifests", () => {
    const violations: string[] = [];
    for (const rel of MANIFEST_PATHS) {
      const parsed = JSON.parse(NodeFS.readFileSync(NodePath.join(REPO_ROOT, rel), "utf8")) as {
        name?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (parsed.name?.startsWith("@t3tools/") || parsed.name === "t3") {
        violations.push(`${rel}: package name is ${JSON.stringify(parsed.name)}`);
      }
      for (const depMap of [parsed.dependencies, parsed.devDependencies]) {
        if (!depMap) continue;
        for (const depName of Object.keys(depMap)) {
          if (depName.startsWith("@t3tools/") || depName === "t3") {
            violations.push(`${rel}: dependency ${JSON.stringify(depName)}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids rebranded legacy identifiers in web/server/desktop runtime sources", () => {
    const sourceDirs = [
      NodePath.join(REPO_ROOT, "apps/desktop/src"),
      NodePath.join(REPO_ROOT, "apps/server/src"),
      NodePath.join(REPO_ROOT, "apps/web/src"),
      ...NodeFS.readdirSync(NodePath.join(REPO_ROOT, "packages"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => NodePath.join(REPO_ROOT, "packages", entry.name, "src"))
        .filter((dir) => NodeFS.existsSync(dir)),
    ];
    const exts = new Set([".ts", ".tsx", ".css"]);
    const violations: string[] = [];

    for (const dir of sourceDirs) {
      for (const filePath of walkFiles(dir, exts)) {
        if (
          filePath.endsWith(".test.ts") ||
          filePath.endsWith(".test.tsx") ||
          filePath.endsWith(".testkit.ts") ||
          filePath.includes("/testkit/") ||
          filePath.includes("/testing/") ||
          filePath.includes("/testFixtures/") ||
          filePath.endsWith("legacyCliLauncher.ts")
        ) {
          continue;
        }
        const rel = NodePath.relative(REPO_ROOT, filePath);
        const content = NodeFS.readFileSync(filePath, "utf8");
        for (const rule of DISALLOWED_BUNDLE_RULES) {
          if (rule.allowFiles?.some((allowed) => rel === allowed)) continue;
          const match = rule.pattern.exec(content);
          if (match) {
            violations.push(`${rel}: ${rule.name} (${JSON.stringify(match[0])})`);
          }
        }
        if (rel.startsWith("apps/web/src/")) {
          const storageMatches = content.matchAll(/["'`]t3code[:.][^"'`]+["'`]/g);
          for (const match of storageMatches) {
            const literal = match[0].slice(1, -1);
            if (ALLOWED_WEB_STORAGE_DB_NAMES.has(literal)) continue;
            violations.push(`${rel}: legacy web storage/event key (${JSON.stringify(literal)})`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("forbids rebranded legacy identifiers in compiled production bundles", () => {
    const bundleDirs = [
      NodePath.join(REPO_ROOT, "apps/desktop/dist-electron"),
      NodePath.join(REPO_ROOT, "apps/server/dist"),
      NodePath.join(REPO_ROOT, "apps/web/dist"),
    ];
    const exts = new Set([".js", ".cjs", ".mjs", ".html", ".css"]);
    const bundleFiles = bundleDirs.flatMap((dir) => walkFiles(dir, exts));

    // Only assert bundle contents when production bundles have been built.
    if (bundleFiles.length === 0) return;

    const violations: string[] = [];
    for (const filePath of bundleFiles) {
      const rel = NodePath.relative(REPO_ROOT, filePath);
      const content = NodeFS.readFileSync(filePath, "utf8");
      for (const rule of DISALLOWED_BUNDLE_RULES) {
        const match = rule.pattern.exec(content);
        if (match) {
          violations.push(`${rel}: ${rule.name} (${JSON.stringify(match[0])})`);
        }
      }
      if (rel.startsWith("apps/web/dist/") || rel.endsWith("preload.cjs")) {
        const storageMatches = content.matchAll(/["'`]t3code[:.][^"'`\\]+["'`]/g);
        for (const match of storageMatches) {
          const literal = match[0].slice(1, -1);
          if (ALLOWED_WEB_STORAGE_DB_NAMES.has(literal)) continue;
          violations.push(`${rel}: legacy web storage/event key (${JSON.stringify(literal)})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
