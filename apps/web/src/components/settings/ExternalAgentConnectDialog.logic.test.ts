import { describe, expect, it } from "vite-plus/test";

import {
  buildCliTokenCommand,
  buildSkillInstallSnippet,
  canGrantMcpAccess,
  EXTERNAL_AGENT_PRESETS,
  getExternalAgentPreset,
  isLoopbackMcpUrl,
  resolveWorkshopMcpUrl,
} from "./ExternalAgentConnectDialog.logic";

describe("ExternalAgentConnectDialog.logic", () => {
  it("normalizes base URLs to /mcp without duplicating the path", () => {
    expect(resolveWorkshopMcpUrl("https://host.example/")).toBe("https://host.example/mcp");
    expect(resolveWorkshopMcpUrl("https://host.example/mcp/")).toBe("https://host.example/mcp");
    expect(resolveWorkshopMcpUrl("http://127.0.0.1:3773?foo=1")).toBe("http://127.0.0.1:3773/mcp");
    expect(resolveWorkshopMcpUrl(undefined)).toBe("http://127.0.0.1:3773/mcp");
  });

  it("identifies loopback MCP URLs accurately for cloud-agent tunnel warnings", () => {
    expect(isLoopbackMcpUrl("http://127.0.0.1:3773/mcp")).toBe(true);
    expect(isLoopbackMcpUrl("http://localhost:3773/mcp")).toBe(true);
    expect(isLoopbackMcpUrl("https://desk.example.com/mcp")).toBe(false);
  });

  it("enforces least-privilege scope checks for MCP token grants", () => {
    expect(canGrantMcpAccess(["orchestration:read"], "read-only")).toBe(true);
    expect(canGrantMcpAccess(["orchestration:read"], "auto")).toBe(false);
    expect(canGrantMcpAccess(["orchestration:read", "orchestration:operate"], "auto")).toBe(true);
    expect(canGrantMcpAccess(["orchestration:read", "orchestration:operate"], "full-access")).toBe(
      false,
    );
    expect(
      canGrantMcpAccess(
        ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"],
        "full-access",
      ),
    ).toBe(true);
  });

  it("builds placeholder/env-backed client snippets without ever embedding raw tokens", () => {
    const grokbot = getExternalAgentPreset("grokbot").buildSnippet({
      mcpUrl: "https://desk.example/mcp",
      access: "read-only",
    });
    expect(grokbot).toContain('url = "https://desk.example/mcp"');
    expect(grokbot).toContain("${env:WORKSHOP_MCP_TOKEN}");

    const duet = getExternalAgentPreset("duet").buildSnippet({
      mcpUrl: "https://desk.example/mcp",
      access: "auto",
    });
    expect(duet).toContain("Authorization Header: Bearer <WORKSHOP_MCP_TOKEN>");

    const dot = getExternalAgentPreset("dot").buildSnippet({
      mcpUrl: "https://desk.example/mcp",
      access: "read-only",
    });
    expect(dot).toContain("Slug: alstead-workshop");
    expect(dot).toContain("Authorization: Bearer <WORKSHOP_MCP_TOKEN>");

    const claude = getExternalAgentPreset("claude-code").buildSnippet({
      mcpUrl: "https://desk.example/mcp",
      access: "read-only",
    });
    expect(claude).toContain("${WORKSHOP_MCP_TOKEN}");
    expect(claude).toContain("claude mcp login alstead-workshop");

    const codex = getExternalAgentPreset("codex").buildSnippet({
      mcpUrl: "https://desk.example/mcp",
      access: "read-only",
    });
    expect(codex).toContain("--bearer-token-env-var WORKSHOP_MCP_TOKEN");
    expect(codex).not.toContain('export WORKSHOP_MCP_TOKEN="');

    const generic = getExternalAgentPreset("generic");
    const parsed = JSON.parse(
      generic.buildSnippet({
        mcpUrl: "https://desk.example/mcp",
        access: "read-only",
      }),
    ) as {
      mcpServers: {
        "alstead-workshop": {
          args: ReadonlyArray<string>;
          env: { WORKSHOP_MCP_TOKEN: string };
        };
      };
    };
    expect(parsed.mcpServers["alstead-workshop"].args).toContain("mcp-bridge");
    expect(parsed.mcpServers["alstead-workshop"].args).toContain("--token-env");
    expect(parsed.mcpServers["alstead-workshop"].env.WORKSHOP_MCP_TOKEN).toBe(
      "<WORKSHOP_MCP_TOKEN>",
    );

    expect(EXTERNAL_AGENT_PRESETS.map((preset) => preset.id)).toEqual([
      "grokbot",
      "duet",
      "dot",
      "claude-code",
      "codex",
      "chatgpt",
      "generic",
    ]);
  });

  it("builds safe host CLI commands and skill install instructions", () => {
    expect(buildCliTokenCommand({ label: 'Grok "Desk"', access: "read-only", ttlDays: 90 })).toBe(
      'alstead auth mcp-client issue --label "Grok \\"Desk\\"" --access read-only --ttl 90d --token-only',
    );
    expect(buildSkillInstallSnippet()).toContain("skills/alstead-workshop/SKILL.md");
  });
});
