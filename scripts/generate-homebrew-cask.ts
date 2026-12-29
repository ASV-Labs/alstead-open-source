#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off

import * as NodeCrypto from "node:crypto";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

export const HOMEBREW_CASK_RELATIVE_PATH = "release/homebrew/alstead-workshop.rb";
export const DEFAULT_HOMEBREW_DMG_BASE_URL = "https://alstead.asv-labs.com/workshop-updates";
export const ARM64_SHA256_PLACEHOLDER = "REPLACE_WITH_ARM64_DMG_SHA256";
export const X64_SHA256_PLACEHOLDER = "REPLACE_WITH_X64_DMG_SHA256";

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

export class HomebrewCaskValidationError extends Schema.TaggedError<HomebrewCaskValidationError>()(
  "HomebrewCaskValidationError",
  {
    field: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid Homebrew cask ${this.field}: ${this.detail}`;
  }
}

export interface RenderHomebrewCaskInput {
  readonly version: string;
  readonly arm64Sha256: string;
  readonly x64Sha256: string;
  readonly baseUrl?: string | undefined;
  readonly allowPlaceholders?: boolean | undefined;
}

const DesktopPackageJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
  }),
);
const decodeDesktopPackageJson = Schema.decodeUnknownEffect(DesktopPackageJson);
const isHomebrewCaskValidationError = Schema.is(HomebrewCaskValidationError);

export function dmgArtifactFileName(version: string, arch: "arm64" | "x64"): string {
  return `Alstead-Workshop-${version}-${arch}.dmg`;
}

function normalizeSha256(
  value: string,
  field: "arm64Sha256" | "x64Sha256",
  placeholder: string,
  allowPlaceholders: boolean,
): string {
  const trimmed = value.trim();
  if (allowPlaceholders && trimmed === placeholder) {
    return trimmed;
  }
  if (!SHA256_HEX_PATTERN.test(trimmed)) {
    throw new HomebrewCaskValidationError({
      field,
      detail: `Expected a 64-character hex SHA-256 digest, received '${value}'.`,
    });
  }
  return trimmed.toLowerCase();
}

function normalizeBaseUrl(rawBaseUrl: string | undefined): {
  readonly baseUrl: string;
  readonly verifiedHostPath: string | null;
} {
  const candidate = (rawBaseUrl ?? DEFAULT_HOMEBREW_DMG_BASE_URL).trim().replace(/\/+$/u, "");
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new HomebrewCaskValidationError({
      field: "baseUrl",
      detail: `Expected a valid https URL, received '${candidate}'.`,
    });
  }
  if (parsed.protocol !== "https:" || parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new HomebrewCaskValidationError({
      field: "baseUrl",
      detail: `Expected an https URL without query or fragment, received '${candidate}'.`,
    });
  }
  const hostAndPath = `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}/`;
  return {
    baseUrl: `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`,
    verifiedHostPath: parsed.host === "github.com" ? null : hostAndPath,
  };
}

export function renderHomebrewCask(input: RenderHomebrewCaskInput): string {
  const version = input.version.trim();
  if (!SEMVER_PATTERN.test(version)) {
    throw new HomebrewCaskValidationError({
      field: "version",
      detail: `Expected a semver release version, received '${input.version}'.`,
    });
  }

  const allowPlaceholders = input.allowPlaceholders ?? false;
  const arm64Sha256 = normalizeSha256(
    input.arm64Sha256,
    "arm64Sha256",
    ARM64_SHA256_PLACEHOLDER,
    allowPlaceholders,
  );
  const x64Sha256 = normalizeSha256(
    input.x64Sha256,
    "x64Sha256",
    X64_SHA256_PLACEHOLDER,
    allowPlaceholders,
  );
  const { baseUrl, verifiedHostPath } = normalizeBaseUrl(input.baseUrl);
  const dmgTemplate = `${baseUrl}/${dmgArtifactFileName("#{version}", "#{arch}" as "arm64" | "x64")}`;

  const urlLines =
    verifiedHostPath === null
      ? [`  url "${dmgTemplate}"`]
      : [`  url "${dmgTemplate}",`, `      verified: "${verifiedHostPath}"`];

  return [
    'cask "alstead-workshop" do',
    '  arch arm: "arm64", intel: "x64"',
    "",
    `  version "${version}"`,
    `  sha256 arm: "${arm64Sha256}",`,
    `         intel: "${x64Sha256}"`,
    "",
    ...urlLines,
    '  name "Alstead Workshop"',
    '  desc "Local-first autonomous personal agent harness and AI workstation"',
    '  homepage "https://alstead.asv-labs.com/"',
    "",
    "  livecheck do",
    `    url "${baseUrl}/latest-mac.yml"`,
    "    strategy :electron_builder",
    "  end",
    "",
    "  auto_updates true",
    '  depends_on macos: ">= :ventura"',
    "",
    '  app "Alstead Workshop.app"',
    "",
    "  zap trash: [",
    '    "~/Library/Application Support/Alstead Workshop",',
    '    "~/Library/Caches/com.asaltyvet.alstead.workshop",',
    '    "~/Library/Preferences/com.asaltyvet.alstead.workshop.plist",',
    '    "~/Library/Saved Application State/com.asaltyvet.alstead.workshop.savedState",',
    "  ]",
    "end",
    "",
  ].join("\n");
}

const sha256File = Effect.fn("generateHomebrewCask.sha256File")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(filePath);
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
});

export interface GenerateHomebrewCaskOptions {
  readonly rootDir?: string | undefined;
  readonly outPath?: string | undefined;
  readonly version?: string | undefined;
  readonly arm64Sha256?: string | undefined;
  readonly x64Sha256?: string | undefined;
  readonly arm64DmgPath?: string | undefined;
  readonly x64DmgPath?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly allowPlaceholders?: boolean | undefined;
  readonly check?: boolean | undefined;
}

export const generateHomebrewCask = Effect.fn("generateHomebrewCask")(function* (
  options: GenerateHomebrewCaskOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const outPath = path.resolve(rootDir, options.outPath ?? HOMEBREW_CASK_RELATIVE_PATH);

  let version = options.version;
  if (version === undefined) {
    const desktopPkgText = yield* fs.readFileString(
      path.join(rootDir, "apps/desktop/package.json"),
    );
    const parsed = yield* decodeDesktopPackageJson(desktopPkgText).pipe(
      Effect.mapError(
        () =>
          new HomebrewCaskValidationError({
            field: "version",
            detail: "apps/desktop/package.json does not contain a string version.",
          }),
      ),
    );
    version = parsed.version;
  }

  const arm64Sha256 =
    options.arm64Sha256 ??
    (options.arm64DmgPath !== undefined
      ? yield* sha256File(path.resolve(rootDir, options.arm64DmgPath))
      : ARM64_SHA256_PLACEHOLDER);

  const x64Sha256 =
    options.x64Sha256 ??
    (options.x64DmgPath !== undefined
      ? yield* sha256File(path.resolve(rootDir, options.x64DmgPath))
      : X64_SHA256_PLACEHOLDER);

  const rendered = yield* Effect.try({
    try: () =>
      renderHomebrewCask({
        version,
        arm64Sha256,
        x64Sha256,
        baseUrl: options.baseUrl,
        allowPlaceholders: options.allowPlaceholders ?? false,
      }),
    catch: (error) =>
      isHomebrewCaskValidationError(error)
        ? error
        : new HomebrewCaskValidationError({
            field: "render",
            detail: String(error),
          }),
  });

  if (options.check) {
    const existing = yield* fs.readFileString(outPath);
    if (existing !== rendered) {
      return yield* new HomebrewCaskValidationError({
        field: "cask",
        detail: `${outPath} is out of date.`,
      });
    }
    return { outPath, changed: false, contents: rendered };
  }

  yield* fs.makeDirectory(path.dirname(outPath), { recursive: true });
  const existing = yield* fs.readFileString(outPath).pipe(Effect.orElseSucceed(() => undefined));
  if (existing === rendered) {
    return { outPath, changed: false, contents: rendered };
  }
  yield* fs.writeFileString(outPath, rendered);
  return { outPath, changed: true, contents: rendered };
});

const generateHomebrewCaskCommand = Command.make(
  "generate-homebrew-cask",
  {
    version: Flag.String("version").pipe(Flag.optional),
    arm64Sha256: Flag.String("arm64-sha256").pipe(Flag.optional),
    x64Sha256: Flag.String("x64-sha256").pipe(Flag.optional),
    arm64Dmg: Flag.String("arm64-dmg").pipe(Flag.optional),
    x64Dmg: Flag.String("x64-dmg").pipe(Flag.optional),
    baseUrl: Flag.String("base-url").pipe(Flag.optional),
    out: Flag.String("out").pipe(Flag.optional),
    allowPlaceholders: Flag.Boolean("allow-placeholders").pipe(Flag.withDefault(false)),
    check: Flag.Boolean("check").pipe(Flag.withDefault(false)),
  },
  ({ version, arm64Sha256, x64Sha256, arm64Dmg, x64Dmg, baseUrl, out, allowPlaceholders, check }) =>
    Effect.gen(function* () {
      const result = yield* generateHomebrewCask({
        version: Option.getOrUndefined(version),
        arm64Sha256: Option.getOrUndefined(arm64Sha256),
        x64Sha256: Option.getOrUndefined(x64Sha256),
        arm64DmgPath: Option.getOrUndefined(arm64Dmg),
        x64DmgPath: Option.getOrUndefined(x64Dmg),
        baseUrl: Option.getOrUndefined(baseUrl),
        outPath: Option.getOrUndefined(out),
        allowPlaceholders,
        check,
      });
      yield* Console.log(
        `${result.changed ? "Updated" : "Verified"} Homebrew cask at ${result.outPath}`,
      );
    }),
);

if (import.meta.main) {
  Command.run(generateHomebrewCaskCommand, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
