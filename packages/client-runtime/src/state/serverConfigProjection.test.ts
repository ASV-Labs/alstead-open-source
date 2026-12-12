import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { applyServerConfigProjection } from "./serverConfigProjection.ts";

describe("applyServerConfigProjection providerStatuses", () => {
  const server = (status: string, running: number) => ({
    id: "rtx",
    displayName: "rtx",
    baseUrl: "http://localhost:8888/v1",
    enabled: true,
    status,
    checkedAt: null,
    models: [{ id: "glm", servedContextWindow: 131072 }],
    load: { running, waiting: 0 },
  });
  const projectionWith = (inferenceServers: unknown) =>
    Option.some({
      config: { providers: [], inferenceServers } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });
  const statuses = (payload: object) =>
    ({
      version: 1,
      type: "providerStatuses",
      payload: { providers: [], ...payload },
    }) as unknown as ServerConfigStreamEvent;
  const configOf = (projection: ReturnType<typeof applyServerConfigProjection>) =>
    Option.getOrThrow(projection).config;

  it("folds probed inference servers into the config", () => {
    const next = configOf(
      applyServerConfigProjection(
        projectionWith([server("checking", 0)]),
        statuses({ inferenceServers: [server("ready", 2)] }),
      ),
    );
    expect(next.inferenceServers?.[0]?.status).toBe("ready");
    expect(next.inferenceServers?.[0]?.load?.running).toBe(2);
  });

  it("keeps the snapshot's servers when an older server omits them, and clears on empty", () => {
    const current = projectionWith([server("ready", 1)]);
    const kept = configOf(applyServerConfigProjection(current, statuses({})));
    expect(kept.inferenceServers).toBe(Option.getOrThrow(current).config.inferenceServers);
    const cleared = configOf(
      applyServerConfigProjection(current, statuses({ inferenceServers: [] })),
    );
    expect(cleared.inferenceServers).toEqual([]);
  });
});
