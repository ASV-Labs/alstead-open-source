import { describe, expect, it } from "vite-plus/test";

import { enforceLocalOnlyBriefPolicyPatch } from "./morningBriefPresentation";

describe("enforceLocalOnlyBriefPolicyPatch", () => {
  it("always enforces localOnly=true on morning brief policy patches ($0 guarantee)", () => {
    const patch = enforceLocalOnlyBriefPolicyPatch({
      enabled: true,
      runHourLocal: 6,
      autoUnloadAfterRun: true,
    });
    expect(patch.localOnly).toBe(true);
    expect(patch.enabled).toBe(true);
    expect(patch.runHourLocal).toBe(6);
    expect(patch.autoUnloadAfterRun).toBe(true);
  });
});
