import type { AuthEnvironmentScope, AuthMcpClientAccess } from "@alstead/contracts";
import { isLoopbackHost } from "@alstead/shared/preview";

export type ExternalAgentPresetId =
  | "grokbot"
  | "duet"
  | "dot"
  | "claude-code"
  | "codex"
  | "chatgpt"
  | "generic";

export interface ExternalAgentSnippetInput {
  readonly mcpUrl: string;
  readonly access: AuthMcpClientAccess;
}

export interface ExternalAgentPreset {
  readonly id: ExternalAgentPresetId;
  readonly label: string;
  readonly defaultClientLabel: string;
  readonly transportSummary: string;
  readonly requiresPublicHttps: boolean;
  readonly steps: ReadonlyArray<string>;
  readonly snippetLabel: string;
  readonly buildSnippet: (input: ExternalAgentSnippetInput) => string;
}

const TOKEN_PLACEHOLDER = "<WORKSHOP_MCP_TOKEN>";

export function resolveWorkshopMcpUrl(baseUrl: string | null | undefined): string {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return "http://127.0.0.1:3773/mcp";
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    parsed.pathname = cleanPath.endsWith("/mcp") ? cleanPath : `${cleanPath}/mcp`;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    const stripped = trimmed.replace(/\/+$/, "");
    return stripped.endsWith("/mcp") ? stripped : `${stripped}/mcp`;
  }
}

export function isLoopbackMcpUrl(mcpUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(mcpUrl).hostname);
  } catch {
    return false;
  }
}

export function requiredScopesForMcpAccess(
  access: AuthMcpClientAccess,
): ReadonlyArray<AuthEnvironmentScope> {
  if (access === "read-only") {
    return ["orchestration:read"];
  }
  if (access === "full-access") {
    return [
      "orchestration:read",
      "orchestration:operate",
      "settings:write",
      "source-control:write",
    ];
  }
  return ["orchestration:read", "orchestration:operate"];
}

export function canGrantMcpAccess(
  delegatableScopes: ReadonlyArray<AuthEnvironmentScope> | null | undefined,
  access: AuthMcpClientAccess,
): boolean {
  if (!delegatableScopes) return true;
  return requiredScopesForMcpAccess(access).every((scope) => delegatableScopes.includes(scope));
}

export function buildCliTokenCommand(input: {
  readonly label: string;
  readonly access: AuthMcpClientAccess;
  readonly ttlDays: number;
}): string {
  const safeLabel = (input.label.trim() || "External Agent").replaceAll('"', '\\"');
  return `alstead auth mcp-client issue --label "${safeLabel}" --access ${input.access} --ttl ${input.ttlDays}d --token-only`;
}

export function buildSkillInstallSnippet(): string {
  return [
    "# Portable skill file inside the Alstead Workshop repo:",
    "skills/alstead-workshop/SKILL.md",
    "",
    "# Copy into any agent's skills directory (example):",
    "mkdir -p ~/.agents/skills/alstead-workshop",
    "cp skills/alstead-workshop/SKILL.md ~/.agents/skills/alstead-workshop/SKILL.md",
  ].join("\n");
}

export const EXTERNAL_AGENT_PRESETS: ReadonlyArray<ExternalAgentPreset> = [
  {
    id: "grokbot",
    label: "Grokbot",
    defaultClientLabel: "Grokbot",
    transportSummary: "Streamable HTTP (OAuth 2.1 or env-backed Bearer header)",
    requiresPublicHttps: true,
    steps: [
      "Open Grokbot (grok.com/bot or the Grok Bot desktop app) → Settings → MCP Servers → Add Server.",
      "Paste the Workshop /mcp HTTPS URL below (use Alstead Connect, Tailscale Funnel, or Cloudflare Tunnel for cloud Grokbot).",
      "Choose OAuth (auto-discovered, no client ID needed), or store your copied token in WORKSHOP_MCP_TOKEN / Grokbot's secret header field.",
    ],
    snippetLabel: "Grokbot config.toml (env-backed token)",
    buildSnippet: ({ mcpUrl }) =>
      [
        "[mcp_servers.alstead_workshop]",
        `url = "${mcpUrl}"`,
        "enabled = true",
        "",
        "[mcp_servers.alstead_workshop.headers]",
        'Authorization = "Bearer ${env:WORKSHOP_MCP_TOKEN}"',
      ].join("\n"),
  },
  {
    id: "duet",
    label: "Duet",
    defaultClientLabel: "Duet",
    transportSummary: "Streamable HTTP Custom Connector (OAuth 2.1 or Bearer header)",
    requiresPublicHttps: true,
    steps: [
      "Open Duet → Customize → Connectors → Add → Add Custom Connector.",
      "Paste the Workshop /mcp HTTPS URL below.",
      "Choose OAuth to approve in your browser, or paste your copied token directly into Duet's masked Authorization header field.",
    ],
    snippetLabel: "Duet custom connector settings",
    buildSnippet: ({ mcpUrl }) =>
      [
        "Name: Alstead Workshop",
        `Remote MCP Server URL: ${mcpUrl}`,
        `Authorization Header: Bearer ${TOKEN_PLACEHOLDER}`,
      ].join("\n"),
  },
  {
    id: "dot",
    label: "Dot",
    defaultClientLabel: "Dot",
    transportSummary: "Streamable HTTP MCP Server (Bearer header)",
    requiresPublicHttps: true,
    steps: [
      "Open Dot → Settings → Connections → Add MCP Server.",
      "Set Name to Alstead Workshop, Slug to alstead-workshop, and paste the HTTPS /mcp URL.",
      "Paste your copied token directly into Dot's masked Authorization header field and save.",
    ],
    snippetLabel: "Dot MCP connection values",
    buildSnippet: ({ mcpUrl }) =>
      [
        "Name: Alstead Workshop",
        "Slug: alstead-workshop",
        `URL: ${mcpUrl}`,
        `Header: Authorization: Bearer ${TOKEN_PLACEHOLDER}`,
      ].join("\n"),
  },
  {
    id: "claude-code",
    label: "Claude Code",
    defaultClientLabel: "Claude Code",
    transportSummary: "Streamable HTTP (OAuth login recommended, or env-backed Bearer header)",
    requiresPublicHttps: false,
    steps: [
      "Recommended: register with OAuth (claude mcp add --transport http alstead-workshop <url>, then claude mcp login alstead-workshop).",
      "For a scoped bearer token without writing it to shell history or process arguments, read it into WORKSHOP_MCP_TOKEN via stdin first, or configure it in Claude's user MCP settings file.",
    ],
    snippetLabel: "Claude Code CLI (OAuth or env-referenced header)",
    buildSnippet: ({ mcpUrl }) =>
      [
        "# Option 1 (recommended): OAuth 2.1 browser approval",
        `claude mcp add --transport http alstead-workshop "${mcpUrl}"`,
        "claude mcp login alstead-workshop",
        "",
        "# Option 2: scoped bearer token via env var (read silently so it stays out of shell history)",
        'read -rs -p "WORKSHOP_MCP_TOKEN: " WORKSHOP_MCP_TOKEN && echo && export WORKSHOP_MCP_TOKEN',
        `claude mcp add --transport http --scope user alstead-workshop "${mcpUrl}" \\`,
        '  --header "Authorization: Bearer ${WORKSHOP_MCP_TOKEN}"',
      ].join("\n"),
  },
  {
    id: "codex",
    label: "Codex",
    defaultClientLabel: "Codex",
    transportSummary: "Streamable HTTP (env-backed Bearer token or OAuth)",
    requiresPublicHttps: false,
    steps: [
      "Load your copied token into WORKSHOP_MCP_TOKEN from your secret store or read -rs (never put raw tokens in shell history).",
      "Register the server with Codex using --bearer-token-env-var WORKSHOP_MCP_TOKEN so Codex reads it from the environment.",
    ],
    snippetLabel: "Codex CLI (env-backed token)",
    buildSnippet: ({ mcpUrl }) =>
      [
        "# Load token into env without recording it in shell history:",
        'read -rs -p "WORKSHOP_MCP_TOKEN: " WORKSHOP_MCP_TOKEN && echo && export WORKSHOP_MCP_TOKEN',
        `codex mcp add alstead-workshop --url "${mcpUrl}" --bearer-token-env-var WORKSHOP_MCP_TOKEN`,
      ].join("\n"),
  },
  {
    id: "chatgpt",
    label: "ChatGPT",
    defaultClientLabel: "ChatGPT",
    transportSummary: "Remote Streamable HTTP MCP (OAuth 2.1)",
    requiresPublicHttps: true,
    steps: [
      "Open ChatGPT → Settings → Apps & Connectors → Create custom MCP app.",
      "Set the server URL to your public HTTPS /mcp address (Alstead Connect, Tailscale Funnel, or Cloudflare Tunnel).",
      "Choose OAuth authentication (discovered automatically; no client ID or secret required) and approve on this machine.",
    ],
    snippetLabel: "ChatGPT MCP server URL",
    buildSnippet: ({ mcpUrl }) =>
      [
        `Server URL: ${mcpUrl}`,
        "Auth: OAuth 2.1 (PKCE + Dynamic Client Registration — auto-discovered)",
      ].join("\n"),
  },
  {
    id: "generic",
    label: "Generic / Stdio",
    defaultClientLabel: "External MCP Agent",
    transportSummary: "Direct Streamable HTTP, stdio bridge, or one-shot CLI",
    requiresPublicHttps: false,
    steps: [
      "For native HTTP MCP clients, point at the /mcp URL with Authorization: Bearer <token>.",
      "For stdio-only desktop clients (Cursor, Claude Desktop, Windsurf), spawn alstead mcp-bridge with --token-env WORKSHOP_MCP_TOKEN and supply the token through your host's env/secret config.",
    ],
    snippetLabel: "Stdio bridge JSON (env-backed placeholder)",
    buildSnippet: ({ mcpUrl }) =>
      JSON.stringify(
        {
          mcpServers: {
            "alstead-workshop": {
              command: "alstead",
              args: ["mcp-bridge", "--url", mcpUrl, "--token-env", "WORKSHOP_MCP_TOKEN"],
              env: {
                WORKSHOP_MCP_TOKEN: TOKEN_PLACEHOLDER,
              },
            },
          },
        },
        null,
        2,
      ),
  },
];

export function getExternalAgentPreset(id: ExternalAgentPresetId): ExternalAgentPreset {
  return EXTERNAL_AGENT_PRESETS.find((preset) => preset.id === id) ?? EXTERNAL_AGENT_PRESETS[0]!;
}
