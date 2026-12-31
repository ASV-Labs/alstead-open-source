// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MemoryHubConsentDecision, MemoryOutboundConsentRequest } from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { OutboundMemoryConsentBanner } from "./OutboundMemoryConsentBanner";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("OutboundMemoryConsentBanner", () => {
  it("renders exact memory summaries and triggers all 4 consent decisions", () => {
    const onResolve = vi.fn<(decision: MemoryHubConsentDecision) => void>();
    const request: MemoryOutboundConsentRequest = {
      consentId: "cns_1",
      destination: "web_search",
      providerLabel: "Perplexity",
      queryPreview: "Best local LLM quantizations",
      memoryIds: ["m1"],
      memorySummaries: [
        {
          id: "m1",
          category: "work",
          title: "Apple Silicon M3 Max",
          preview: "Runs 128 GB unified memory",
        },
      ],
    };

    act(() => {
      root.render(<OutboundMemoryConsentBanner request={request} onResolve={onResolve} />);
    });

    expect(container.textContent).toContain("Apple Silicon M3 Max");
    expect(container.textContent).toContain("Runs 128 GB unified memory");

    const buttons = Array.from(container.querySelectorAll("button"));
    const byLabel = (label: string) => buttons.find((b) => b.textContent?.trim() === label);

    act(() => {
      byLabel("Send once with memories")?.click();
      byLabel("Send without memories")?.click();
      byLabel("Always allow")?.click();
      byLabel("Cancel")?.click();
    });

    expect(onResolve.mock.calls.map((c) => c[0])).toEqual([
      "send_once",
      "send_without_memories",
      "always_allow_provider",
      "cancel",
    ]);
  });
});
