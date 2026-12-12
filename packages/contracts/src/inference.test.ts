import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  InferenceModelPullInput,
  InferenceImageCheckResult,
  InferenceServerModel,
  InferenceThreadLastRequest,
  InferenceThreadStopReply,
  isPrivateNetworkAddress,
} from "./inference.ts";

describe("InferenceThreadStopReply", () => {
  it("reads a stop for a reason this client does not know as no stop", () => {
    const decode = Schema.decodeUnknownSync(InferenceThreadStopReply);
    const stop = { serverId: "rtx", model: "m", at: "2026-11-08T12:00:00.000Z" };
    expect(decode({ stop: { ...stop, reason: "loop" } }).stop?.reason).toBe("loop");
    expect(decode({ stop: { ...stop, reason: "too-hot" } })).toEqual({ stop: null });
    expect(decode({ stop: null })).toEqual({ stop: null });
  });
});

describe("InferenceThreadLastRequest", () => {
  it("reads a stop reason this client does not know as no stop reason", () => {
    const decode = Schema.decodeUnknownSync(InferenceThreadLastRequest);
    const last = {
      serverId: "rtx",
      model: "m",
      completedAt: "2026-11-08T12:00:00.000Z",
      promptTokens: null,
      cachedPromptTokens: null,
      completionTokens: null,
      queueWaitMs: null,
      ttftMs: null,
      decodeTokensPerSecond: null,
    };
    expect(decode({ ...last, stopReason: "idle" }).stopReason).toBe("idle");
    const unknown = decode({ ...last, stopReason: "too-hot" });
    expect(unknown.model).toBe("m");
    expect(unknown.stopReason).toBeUndefined();
    expect(decode(last)).not.toHaveProperty("stopReason");
  });
});

describe("isPrivateNetworkAddress", () => {
  it("accepts loopback, private, link-local, tailnet and mDNS hosts", () => {
    for (const address of [
      "http://localhost:11434/v1",
      "http://127.0.0.1:8080/v1",
      "http://10.0.0.5/v1",
      "http://172.20.1.2:8000/v1",
      "http://192.168.1.20:1234/v1",
      "http://169.254.10.1/v1",
      "http://100.101.102.103:11434/v1",
      "http://gpu-box.local:11434/v1",
      "https://gpu.tail1234.ts.net/v1",
      "http://[::1]:8080/v1",
      "http://[fd7a:115c:a1e0::1]:11434/v1",
      "http://[fe80::1]/v1",
      "http://[::ffff:192.168.1.20]/v1",
    ]) {
      expect(isPrivateNetworkAddress(address), address).toBe(true);
    }
  });

  it("refuses public hosts, including ones next to private ranges", () => {
    for (const address of [
      "https://api.openai.com/v1",
      "https://openrouter.ai/api/v1",
      "http://8.8.8.8/v1",
      "http://172.32.0.1/v1",
      "http://100.128.0.1/v1",
      "http://192.169.1.1/v1",
      "http://[2606:4700::1111]/v1",
      "http://[::ffff:8.8.8.8]/v1",
      "https://local.example.com/v1",
      "https://models.ts.net.example.com/v1",
      "x@",
    ]) {
      expect(isPrivateNetworkAddress(address), address).toBe(false);
    }
  });
});

describe("forward-compatible image support", () => {
  it("keeps a model whose image source or check outcome a newer server added", () => {
    const model = Schema.decodeUnknownSync(InferenceServerModel)({
      id: "glm",
      capabilities: { image: { supported: false, source: "benchmarked" } },
    });
    expect(model.capabilities?.image).toEqual({ supported: false, source: "reported" });
    expect(
      Schema.decodeUnknownSync(InferenceImageCheckResult)({ outcome: "partial", detail: "x" }),
    ).toEqual({ outcome: "unknown", detail: "x" });
  });
});

const decodePullInput = Schema.decodeUnknownOption(InferenceModelPullInput);

describe("InferenceModelPullInput", () => {
  const accepts = (model: string) =>
    decodePullInput({
      baseUrl: "http://127.0.0.1:11434/v1",
      model,
    })._tag === "Some";

  it("takes names in Ollama's own registry", () => {
    for (const model of ["qwen3-coder:30b", "qwen3-coder-next", "user/qwen2.5-coder:7b-q4_K_M"]) {
      expect(accepts(model)).toBe(true);
    }
  });

  it("refuses names that point Ollama at another registry, or carry a path or query", () => {
    for (const model of [
      "hf.co/user/model:Q4_K_M",
      "registry.example.com:5000/ns/model",
      "http://example.com/ns/model",
      "a/b/c",
      "../model",
      "model?insecure=true",
      "model:tag:other",
      "model:",
      "",
    ]) {
      expect(accepts(model)).toBe(false);
    }
  });
});
