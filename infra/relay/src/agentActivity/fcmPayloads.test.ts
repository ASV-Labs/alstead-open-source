import { describe, expect, it } from "vite-plus/test";
import { fitFcmData } from "./fcmPayloads.ts";

const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

describe("fitFcmData", () => {
  it("strips control characters from protected keys and stays within 4,096 bytes", () => {
    const fitted = fitFcmData({
      t3_kind: `agent_activity${"\u0000".repeat(1000)}`,
      active: `true${"\u0007".repeat(100)}`,
      alert_path: `/threads${"\n".repeat(100)}`,
      activity_path: `/threads${"\r".repeat(100)}`,
      activity_title: "1 active agent",
    });

    expect(byteLength(fitted)).toBeLessThanOrEqual(4096);
    expect(fitted.t3_kind).toBe("agent_activity");
    expect(fitted.active).toBe("true");
    expect(fitted.alert_path).toBe("/threads");
    expect(fitted.activity_path).toBe("/threads");
  });

  it("drops lowest-priority optional keys when hundreds of non-text keys exceed 4,096 bytes", () => {
    const input: Record<string, string> = {
      t3_kind: "agent_activity",
      active: "true",
      alert_path: "/",
      activity_path: "/",
      alert_title: "Done",
      alert_body: "Finished task",
    };
    for (let i = 0; i < 400; i += 1) {
      input[`extra_key_${i}`] = `value_${i}`;
    }

    const fitted = fitFcmData(input);
    expect(byteLength(fitted)).toBeLessThanOrEqual(4096);
    expect(fitted.t3_kind).toBe("agent_activity");
    expect(fitted.active).toBe("true");
    expect(fitted.alert_path).toBe("/");
    expect(fitted.activity_path).toBe("/");
    expect(Object.keys(fitted).length).toBeLessThan(Object.keys(input).length);
  });

  it("shrinks even huge non-control protected key values under the 4,096-byte ceiling", () => {
    const fitted = fitFcmData({
      t3_kind: "k".repeat(5000),
      active: "true",
      alert_path: "/",
      activity_path: "/",
    });

    expect(byteLength(fitted)).toBeLessThanOrEqual(4096);
  });
});
