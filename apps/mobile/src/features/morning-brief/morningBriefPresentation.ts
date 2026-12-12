import type { MorningBriefSchedulePolicyPatch } from "@t3tools/contracts";

export function enforceLocalOnlyBriefPolicyPatch(
  patch: MorningBriefSchedulePolicyPatch,
): MorningBriefSchedulePolicyPatch {
  // Defense-in-depth: Morning Desk Brief never incurs cloud API charges.
  return {
    ...patch,
    localOnly: true,
  };
}
