/**
 * BUILT_IN_DRIVERS — the static set of `ProviderDriver`s this build ships
 * with.
 *
 * Every driver that the server knows how to instantiate from settings is
 * listed here. The `ProviderInstanceRegistry` iterates this array when
 * resolving `providerInstances` entries; anything not in the array surfaces
 * as an `"unavailable"` shadow snapshot at runtime (see
 * `buildUnavailableProviderSnapshot`).
 *
 * Adding a new first-party driver means:
 *   1. implement `ProviderDriver` in a sibling `Drivers/<Name>Driver.ts`,
 *   2. add it to this array,
 *   3. ensure the runtime layer satisfies its declared `R`.
 *
 * The aggregated `BuiltInDriversEnv` type is the union of every driver's
 * env requirement — the registry layer's `R` is this type, and the runtime
 * layer (ChildProcessSpawner, FileSystem, Path, ServerConfig,
 * OpenCodeRuntime, …) must satisfy it.
 *
 * @module provider/builtInDrivers
 */
import {
  AcpRegistryDriver,
  type AcpRegistryDriverEnv,
} from "@alstead/provider-acp-registry/server";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { CursorDriver, type CursorDriverEnv } from "@alstead/provider-cursor/server";
import { GrokDriver, type GrokDriverEnv } from "@alstead/provider-grok/server";
import { OpenCodeDriver, type OpenCodeDriverEnv } from "@alstead/provider-opencode/server";
import { MuseDriver, type MuseDriverEnv } from "@alstead/provider-muse/server";
import { PiDriver, type PiDriverEnv } from "@alstead/provider-pi/server";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@alstead/provider-core/server/driver";

/**
 * Union of infrastructure services required to construct any built-in
 * driver. The registry layer declares `R = BuiltInDriversEnv`; the runtime
 * layer must provide every service in this union.
 */
export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | CursorDriverEnv
  | GrokDriverEnv
  | OpenCodeDriverEnv
  | PiDriverEnv
  | MuseDriverEnv;

declare const __ALSTEAD_BUILD_ANTIGRAVITY__: boolean | undefined;

/**
 * Antigravity is included in source runs and packaged builds by default (disabled
 * in fresh user settings until opted in via Settings -> Providers). Set
 * `ALSTEAD_BUILD_ANTIGRAVITY=0` at build time to strip it.
 */
export const ANTIGRAVITY_INCLUDED: boolean =
  typeof __ALSTEAD_BUILD_ANTIGRAVITY__ === "undefined" ? true : __ALSTEAD_BUILD_ANTIGRAVITY__;

/** ACP Registry agents this build leaves out, for the same reason. */
export const EXCLUDED_ACP_REGISTRY_AGENT_IDS: ReadonlyArray<string> = ANTIGRAVITY_INCLUDED
  ? []
  : ["antigravity-acp"];

/**
 * Ordered list of built-in drivers. Order matters only for tie-breaking in
 * UI presentation — the registry itself is keyed by `driverKind`, so
 * iteration order has no functional effect on instance lookup.
 */
export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  ClaudeDriver,
  CursorDriver,
  GrokDriver,
  OpenCodeDriver,
  ...(ANTIGRAVITY_INCLUDED ? [AntigravityDriver] : []),
  PiDriver,
  MuseDriver,
  AcpRegistryDriver,
];

/** Services the built-in usage readers need. */
export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof GrokDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderUsageReaderEnv<typeof CursorDriver>
  | ProviderUsageReaderEnv<typeof PiDriver>;

/**
 * The drivers that keep usage history, in the order the usage page reads
 * them: transcript readers first, then scan readers. Aggregation keeps the
 * first copy of a duplicate record, so the order is part of the result.
 */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexDriver,
  GrokDriver,
  PiDriver,
  OpenCodeDriver,
  ...(ANTIGRAVITY_INCLUDED ? [AntigravityDriver] : []),
  CursorDriver,
];
