import {
  InferenceServerId,
  RunId,
  type InferenceServerSnapshot,
  type InferenceThreadStop,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { inferenceStopNotice, inferenceStopRunKey } from "./inference.ts";
import type { ThreadRunSummary } from "./models.ts";

const run = (status: ThreadRunSummary["status"], startedAt = "2026-11-08T12:00:00.000Z") =>
  ({
    runId: RunId.make("run-1"),
    status,
    requestedAt: startedAt,
    startedAt,
    completedAt: null,
    assistantMessageId: null,
  }) satisfies ThreadRunSummary;

const stop: InferenceThreadStop = {
  serverId: InferenceServerId.make("rtx"),
  model: "qwen3-coder",
  reason: "loop",
  at: "2026-11-08T12:01:00.000Z",
};

const servers = [{ id: stop.serverId, displayName: "Desk GPU" }] as Array<InferenceServerSnapshot>;

describe("inferenceStopNotice", () => {
  it("tells a stop only once the run it ended has settled", () => {
    expect(inferenceStopRunKey(run("running"), servers)).toBeNull();
    expect(inferenceStopNotice({ stop, latestRun: run("running"), servers })).toBeNull();
    expect(inferenceStopRunKey(run("failed"), servers)).toBe("run-1:failed");
    expect(inferenceStopNotice({ stop, latestRun: run("failed"), servers })).toEqual({
      title: "Stopped a looping reply",
      description:
        "qwen3-coder on Desk GPU kept repeating the same text, so Alstead Workshop stopped it and freed the model server.",
    });
  });

  it("hides a stop from before the latest run, so sending a message moves on", () => {
    const later = run("completed", "2026-11-08T12:05:00.000Z");
    expect(inferenceStopNotice({ stop, latestRun: later, servers })).toBeNull();
  });

  it("names a model server it has no snapshot for by its id", () => {
    const other = [{ id: "spark", displayName: "Spark" }] as Array<InferenceServerSnapshot>;
    expect(
      inferenceStopNotice({ stop, latestRun: run("failed"), servers: other })?.description,
    ).toMatch(/^qwen3-coder on rtx /);
  });

  it("asks nothing of a computer with no model server", () => {
    expect(inferenceStopRunKey(run("failed"), [])).toBeNull();
    expect(inferenceStopRunKey(run("failed"), undefined)).toBeNull();
  });
});
