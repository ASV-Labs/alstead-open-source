import type { InferenceServerSnapshot } from "@t3tools/contracts";
import { InferenceServerId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeInferenceModelImages,
  inferenceImageCheckOffered,
  inferenceModelTextOnly,
} from "./inferenceImageSupport.ts";

const rtx = InferenceServerId.make("rtx");
const snapshot = (
  models: InferenceServerSnapshot["models"],
  overrides: Partial<InferenceServerSnapshot> = {},
): InferenceServerSnapshot => ({
  id: rtx,
  displayName: "rtx",
  baseUrl: "http://rtx:8888/v1",
  enabled: true,
  status: "ready",
  checkedAt: null,
  models,
  ...overrides,
});
const image = (supported: boolean, checkedAt?: string) => ({
  capabilities: {
    image: {
      supported,
      source: checkedAt === undefined ? ("reported" as const) : ("checked" as const),
      ...(checkedAt === undefined ? {} : { checkedAt }),
    },
  },
});

describe("inferenceModelTextOnly", () => {
  const snapshots = [
    snapshot([{ id: "tiny", ...image(false) }, { id: "GLM", ...image(true) }, { id: "unchecked" }]),
  ];
  const textOnly = (modelSlug: string, serverId?: string | null) =>
    inferenceModelTextOnly({
      serverId: serverId === null ? undefined : (serverId ?? rtx),
      modelSlug,
      snapshots,
    });

  it("warns only for a model known to read text only, under either slug form", () => {
    expect(textOnly("tiny")).toEqual({ serverName: "rtx", model: "tiny" });
    expect(textOnly("t3-rtx/tiny")?.model).toBe("tiny");
    // Unknown means the image is sent, so there is nothing to warn about.
    expect(textOnly("unchecked")).toBeNull();
    expect(textOnly("GLM")).toBeNull();
    expect(textOnly("other")).toBeNull();
  });

  it("says nothing for an instance that is not linked or whose server is unknown", () => {
    expect(textOnly("tiny", null)).toBeNull();
    expect(textOnly("tiny", "elsewhere")).toBeNull();
    expect(textOnly("")).toBeNull();
  });
});

describe("inferenceImageCheckOffered", () => {
  const now = Date.parse("2026-11-08T12:00:00Z");
  const offered = (checkedAt: string | undefined, supported = true) =>
    inferenceImageCheckOffered(
      (image(supported, checkedAt).capabilities as { image: never }).image,
      now,
    );

  it("offers the check when none ran, and again once a day has passed", () => {
    expect(inferenceImageCheckOffered(undefined, now)).toBe(true);
    expect(offered("2026-11-08T11:00:00Z")).toBe(false);
    expect(offered("2026-11-07T11:59:00Z")).toBe(true);
    // What an engine reports does not age out, and an unreadable time never nags.
    expect(offered(undefined)).toBe(false);
    expect(offered("not a time")).toBe(false);
  });

  it("always offers to check again a model a check found text only", () => {
    expect(offered("2026-11-08T11:00:00Z", false)).toBe(true);
    // An engine's own report of text only is not second-guessed.
    expect(inferenceImageCheckOffered({ supported: false, source: "reported" }, now)).toBe(false);
  });
});

describe("describeInferenceModelImages", () => {
  it("names a verdict and stays silent without one", () => {
    expect(describeInferenceModelImages(undefined)).toBeNull();
    expect(describeInferenceModelImages({ supported: true, source: "reported" })).toBe(
      "Reads images",
    );
    expect(describeInferenceModelImages({ supported: false, source: "checked" })).toBe("Text only");
  });
});
