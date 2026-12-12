/**
 * The tool profile a run measures. `full` lists every Workshop MCP tool. `lean` lists the subset the
 * lean profile module defines; a checkout without that module stops a lean run with a clear error.
 *
 * The module is `@t3tools/provider-core/server/mcpToolProfile`, and the eval reads two exports:
 * `isMcpToolInProfile(name, profile)`, which says whether a bare tool name is in a profile, and an
 * optional `LEAN_ORCHESTRATION_INSTRUCTIONS`, the orchestration text a lean session gets instead of
 * the full one.
 */
export const TOOL_PROFILES = ["full", "lean"] as const;
export type ToolProfile = (typeof TOOL_PROFILES)[number];

export interface ToolProfileSelection {
  readonly profile: ToolProfile;
  /** Whether the profile lists a tool, by its bare name. */
  readonly includes: (name: string) => boolean;
  /** Orchestration instructions for this profile, when they differ from the full text. */
  readonly instructions?: string;
}

export const FULL_TOOL_PROFILE: ToolProfileSelection = { profile: "full", includes: () => true };

export const LEAN_PROFILE_MODULE = "@t3tools/provider-core/server/mcpToolProfile";

export class ToolProfileUnavailableError extends Error {
  override readonly name = "ToolProfileUnavailableError";
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** The selection a lean profile module exports, or why it can't be used. */
const leanSelection = (module: unknown): ToolProfileSelection => {
  const includes = isRecord(module) ? module.isMcpToolInProfile : undefined;
  if (typeof includes !== "function") {
    throw new ToolProfileUnavailableError(
      `${LEAN_PROFILE_MODULE} has no isMcpToolInProfile(name, profile) export.`,
    );
  }
  const instructions = isRecord(module) ? module.LEAN_ORCHESTRATION_INSTRUCTIONS : undefined;
  return {
    profile: "lean",
    includes: (name) => includes(name, "lean") === true,
    ...(typeof instructions === "string" ? { instructions } : {}),
  };
};

/** Loads a profile. `load` imports a module by specifier; tests pass their own. */
export const loadToolProfile = async (
  profile: ToolProfile,
  load: (specifier: string) => Promise<unknown> = (specifier) => import(specifier),
): Promise<ToolProfileSelection> => {
  if (profile === "full") return FULL_TOOL_PROFILE;
  let module: unknown;
  try {
    module = await load(LEAN_PROFILE_MODULE);
  } catch (cause) {
    throw new ToolProfileUnavailableError(
      `This checkout has no lean tool profile yet (${LEAN_PROFILE_MODULE} is missing). Run with --tool-profile full, or add the lean profile first.`,
      { cause },
    );
  }
  return leanSelection(module);
};
