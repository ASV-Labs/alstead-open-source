// @vitest-environment jsdom
import {
  ABLITERATED_ACCURACY_DISCLAIMER,
  EnvironmentId,
  type LocalModelsTrendingResult,
} from "@alstead/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { computerHardwareAtom } from "../../state/inference";
import { LocalModelSuggestions } from "./LocalModelSuggestions";

const GIB = 1024 ** 3;
const envId = EnvironmentId.make("env-suggestions-test");

describe("LocalModelSuggestions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders 3 plain-English tiers with tok/s, abliterated section with provenance & disclaimer, and opt-out Popular right now feed", async () => {
    const trendingResult: LocalModelsTrendingResult = {
      enabled: true,
      fetchedAt: "2026-12-30T12:00:00.000Z",
      models: [
        {
          id: "hf:bartowski/Qwen4-35B-A3B-GGUF",
          tag: "hf.co/bartowski/Qwen4-35B-A3B-GGUF:Q4_K_M",
          name: "Qwen4-35B-A3B",
          author: "bartowski",
          downloadsMonthly: 74_500,
          likes: 500,
          parameterLabel: "35B",
          sizeBytesEstimate: 21_000_000_000,
          modalityTags: ["moe"],
          source: "huggingface",
          url: "https://huggingface.co/bartowski/Qwen4-35B-A3B-GGUF",
          fit: "fits",
          estimatedTokPerSec: { min: 48, max: 69 },
        },
      ],
    };

    const onToggleTrending = vi.fn(async () => {});
    const onPullTag = vi.fn(async () => {});

    await act(async () => {
      root.render(
        <RegistryProvider
          initialValues={[
            [
              computerHardwareAtom(envId),
              {
                _tag: "Success",
                value: {
                  totalMemoryBytes: 64 * GIB,
                  unifiedMemory: true,
                  gpus: [],
                  freeDiskBytes: 250 * GIB,
                },
                waiting: false,
                previousValue: undefined,
              } as never,
            ],
          ]}
        >
          <LocalModelSuggestions
            environmentId={envId}
            computerLabel="Mac Studio"
            ollama={{
              engine: "Ollama",
              baseUrl: "http://127.0.0.1:11434/v1",
              models: [],
            }}
            disabled={false}
            onPullingChange={() => {}}
            onPulled={() => {}}
            testOverrides={{
              trending: trendingResult,
              onToggleTrending,
              onPullTag,
            }}
          />
        </RegistryProvider>,
      );
    });

    // 3 plain-English tiers
    expect(container.textContent).toContain("Fast & smaller");
    expect(container.textContent).toContain("Sweet spot — Recommended");
    expect(container.textContent).toContain("Larger & smarter");
    expect(container.textContent).toContain("tok/s");

    // Abliterated section with disclaimer and provenance after expanding
    expect(container.textContent).toContain("Abliterated / Uncensored models");
    expect(container.textContent).toContain(ABLITERATED_ACCURACY_DISCLAIMER);
    const showAblit = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Show"),
    );
    expect(showAblit).toBeDefined();
    await act(async () => {
      showAblit!.click();
    });
    expect(container.textContent).toContain("huihui-ai");
    expect(container.textContent).toContain("Qwen/Qwen4-35B-A3B");

    // Opt-out Popular right now feed + privacy banner + 1-click Turn off
    expect(container.textContent).toContain("Popular right now");
    expect(container.textContent).toContain("zero prompts, search terms, cookies");
    expect(container.textContent).toContain("Qwen4-35B-A3B");
    expect(container.textContent).toContain("~48–69 tok/s");

    const turnOff = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Turn off"),
    );
    expect(turnOff).toBeDefined();
    await act(async () => {
      turnOff!.click();
    });
    expect(onToggleTrending).toHaveBeenCalledWith(false);
    expect(container.textContent).toContain("Popular right now is turned off.");
  });
});
