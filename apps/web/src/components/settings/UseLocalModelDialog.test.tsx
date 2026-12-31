// @vitest-environment jsdom
import { EnvironmentId } from "@alstead/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { computerHardwareAtom } from "../../state/inference";
import {
  CLIENT_OLLAMA_TAG_REGEX,
  estimateTagThroughput,
  UseLocalModelDialog,
} from "./UseLocalModelDialog";

const GIB = 1024 ** 3;
const envId = EnvironmentId.make("env-use-local-test");

describe("UseLocalModelDialog helpers & custom/abliterated/trending pulls", () => {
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

  it("validates custom/abliterated tags and estimates pre-download tok/s", () => {
    expect(CLIENT_OLLAMA_TAG_REGEX.test("hf.co/Org/Model:Quant")).toBe(true);
    expect(CLIENT_OLLAMA_TAG_REGEX.test("owner/model:tag")).toBe(true);
    expect(CLIENT_OLLAMA_TAG_REGEX.test("../secret")).toBe(false);
    expect(CLIENT_OLLAMA_TAG_REGEX.test("https://evil.com/m")).toBe(false);

    const est = estimateTagThroughput("qwen4:35b-a3b", {
      totalMemoryBytes: 64 * GIB,
      unifiedMemory: true,
      gpus: [],
    });
    expect(est).toMatch(/^~\d+–\d+ tok\/s$/);
  });

  it("supports pulling custom/abliterated tags with pre-download tok/s preview in dialog", async () => {
    const testPullTag = vi.fn(async () => {});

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
          <UseLocalModelDialog
            environmentId={envId}
            computerLabel="Mac Studio"
            onAddServer={() => {}}
            onClose={() => {}}
            testPullTag={testPullTag}
            testDiscoverResult={{
              searchedListeningPorts: true,
              servers: [
                {
                  engine: "Ollama",
                  baseUrl: "http://127.0.0.1:11434/v1",
                  models: [{ id: "qwen4:35b-a3b" }],
                },
              ],
            }}
          />
        </RegistryProvider>,
      );
    });

    // Discovered model shows tok/s estimate
    expect(document.body.textContent).toContain("tok/s");

    const input = document.body.querySelector(
      'input[aria-label="Model tag to pull"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();

    // Use React's native input setter so controlled onChange fires
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "hf.co/huihui-ai/Huihui-Qwen4-35B-A3B-abliterated:Q4_K_M");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(document.body.textContent).toContain("Est. ~");
    const pullBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Pull tag"),
    );
    expect(pullBtn).toBeDefined();
    expect(pullBtn?.disabled).toBe(false);

    await act(async () => {
      pullBtn!.click();
    });

    expect(testPullTag).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/v1",
      "hf.co/huihui-ai/Huihui-Qwen4-35B-A3B-abliterated:Q4_K_M",
    );
  });
});
