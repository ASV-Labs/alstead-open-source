import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as HostProcess from "@alstead/shared/HostProcess";

import {
  mergeProviderInstanceEnvironment,
  providerEnvAllowlistForDriver,
  sanitizeProviderBaseEnvironment,
} from "./instanceEnvironment.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it.effect.each([
    { value: "~/.account", tail: ".account" },
    { value: "~\\.account\\work", tail: ".account\\work" },
  ])("expands configured provider homes set to $value", ({ value, tail }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseEnv = {
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
      };
      const environment = yield* mergeProviderInstanceEnvironment(
        [
          { name: "CODEX_HOME", value, sensitive: false },
          { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
          { name: "CUSTOM_VALUE", value, sensitive: false },
        ],
        baseEnv,
      );

      expect(environment).toEqual({
        CODEX_HOME: path.join("/home/ada", tail),
        CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
        CUSTOM_VALUE: value,
      });
      expect(baseEnv).toEqual({
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("leaves inherited provider homes unchanged", () =>
    Effect.gen(function* () {
      const baseEnv = { CODEX_HOME: "~/.codex", CLAUDE_CONFIG_DIR: "~\\.claude" };

      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "CUSTOM_VALUE", value: "~/.custom", sensitive: false }],
          baseEnv,
        ),
      ).toEqual({ ...baseEnv, CUSTOM_VALUE: "~/.custom" });
    }),
  );

  it.effect("overrides inherited environment values and preserves empty strings", () =>
    Effect.gen(function* () {
      expect(
        yield* mergeProviderInstanceEnvironment(
          [
            { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
            { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
          ],
          { ANTHROPIC_API_KEY: "inherited", PATH: "/bin" },
        ),
      ).toMatchObject({
        OPENROUTER_API_KEY: "sk-or-test",
        ANTHROPIC_API_KEY: "",
        PATH: "/bin",
      });
    }),
  );

  it.effect(
    "strips cross-provider secrets and host tokens from inherited baseEnv even without overrides",
    () =>
      Effect.gen(function* () {
        const hostileBaseEnv: NodeJS.ProcessEnv = {
          PATH: "/usr/bin:/bin",
          HOME: "/home/ada",
          LANG: "en_US.UTF-8",
          ANTHROPIC_API_KEY: "sk-ant-secret",
          OPENAI_API_KEY: "sk-openai-secret",
          XAI_API_KEY: "xai-secret",
          GEMINI_API_KEY: "gemini-secret",
          GOOGLE_API_KEY: "google-secret",
          AWS_SECRET_ACCESS_KEY: "aws-secret",
          AWS_SESSION_TOKEN: "aws-session",
          GITHUB_TOKEN: "ghp_secret",
          GH_TOKEN: "gho_secret",
          GITLAB_TOKEN: "glpat_secret",
          NPM_TOKEN: "npm_secret",
          ALSTEAD_AUTH_TOKEN: "alstead-token",
          ALSTEAD_SERVER_SECRET: "alstead-secret",
          T3CODE_AUTH_TOKEN: "t3code-token",
          OPENCODE_SERVER_PASSWORD: "opencode-secret",
        };

        const merged = yield* mergeProviderInstanceEnvironment(undefined, hostileBaseEnv);

        expect(merged).toEqual({
          PATH: "/usr/bin:/bin",
          HOME: "/home/ada",
          LANG: "en_US.UTF-8",
        });
        // Original baseEnv must never be mutated.
        expect(hostileBaseEnv.ANTHROPIC_API_KEY).toBe("sk-ant-secret");
      }),
  );

  it.effect("allows provider-specific allowlisted keys while stripping all other secrets", () =>
    Effect.gen(function* () {
      const baseEnv: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        OPENAI_API_KEY: "sk-openai-secret",
        XAI_API_KEY: "xai-secret",
        GITHUB_TOKEN: "ghp_secret",
        ALSTEAD_SESSION_TOKEN: "host-token",
      };

      const grokEnv = yield* mergeProviderInstanceEnvironment(undefined, baseEnv, {
        allowlist: providerEnvAllowlistForDriver("grok"),
      });
      expect(grokEnv).toEqual({
        PATH: "/usr/bin",
        XAI_API_KEY: "xai-secret",
      });

      const claudeAgentEnv = yield* mergeProviderInstanceEnvironment(
        undefined,
        {
          ...baseEnv,
          ANTHROPIC_AUTH_TOKEN: "anth-token",
          CLAUDE_CODE_OAUTH_TOKEN: "oauth-token",
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
          AWS_ACCESS_KEY_ID: "AKIA1234567890ABCDEF",
          GOOGLE_APPLICATION_CREDENTIALS: "/tmp/gcp.json",
          AZURE_CLIENT_SECRET: "az-secret",
          HF_TOKEN: "hf_secret",
          CLOUDFLARE_API_TOKEN: "cf-secret",
          VERCEL_TOKEN: "vercel-secret",
          SENTRY_AUTH_TOKEN: "sentry-secret",
          DATABASE_URL: "postgres://user:pass@host/db",
        },
        { allowlist: providerEnvAllowlistForDriver("claudeAgent") },
      );
      expect(claudeAgentEnv).toEqual({
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        ANTHROPIC_AUTH_TOKEN: "anth-token",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-token",
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      });

      const piEnv = yield* mergeProviderInstanceEnvironment(undefined, baseEnv, {
        allowlist: providerEnvAllowlistForDriver("pi"),
      });
      expect(piEnv).toEqual({ PATH: "/usr/bin" });

      const claudeEnv = sanitizeProviderBaseEnvironment(baseEnv, ["anthropic_api_key"]);
      expect(claudeEnv).toEqual({
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-secret",
      });
    }),
  );

  it.effect("preserves explicit overrides even for scrubbed key names", () =>
    Effect.gen(function* () {
      const merged = yield* mergeProviderInstanceEnvironment(
        [
          { name: "OPENAI_API_KEY", value: "explicit-openai-key", sensitive: true },
          { name: "GITHUB_TOKEN", value: "explicit-gh-token", sensitive: true },
        ],
        {
          PATH: "/bin",
          ANTHROPIC_API_KEY: "leaked-anthropic",
          ALSTEAD_AUTH_TOKEN: "leaked-host-token",
          OPENAI_API_KEY: "leaked-openai",
        },
      );

      expect(merged).toEqual({
        PATH: "/bin",
        OPENAI_API_KEY: "explicit-openai-key",
        GITHUB_TOKEN: "explicit-gh-token",
      });
    }),
  );
});
