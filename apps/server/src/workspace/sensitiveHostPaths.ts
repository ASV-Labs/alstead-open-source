// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@alstead/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

const SENSITIVE_HOME_DIRECTORIES: ReadonlyArray<ReadonlyArray<string>> = [
  [".ssh"],
  [".aws"],
  [".gnupg"],
  [".kube"],
  [".azure"],
  [".config", "gcloud"],
  [".config", "gh"],
  ["Library", "Keychains"],
  ["Library", "Cookies"],
  ["Library", "Application Support", "Google", "Chrome"],
  ["Library", "Application Support", "1Password"],
  ["Library", "Application Support", "haven"],
  ["Library", "Application Support", "Alstead Workshop"],
  [".alstead", "workshop", "userdata", "secrets"],
  [".alstead", "workshop", "dev", "secrets"],
  [".alstead", "userdata", "secrets"],
  [".alstead", "dev", "secrets"],
  [".haven", "userdata", "secrets"],
  [".haven", "dev", "secrets"],
];

const SENSITIVE_HOME_FILES: ReadonlyArray<ReadonlyArray<string>> = [
  [".netrc"],
  [".npmrc"],
  [".pypirc"],
  [".git-credentials"],
  [".config", "git", "credentials"],
  [".vault-token"],
  [".env"],
  [".zsh_history"],
  [".bash_history"],
  [".pgpass"],
  [".docker", "config.json"],
  [".cargo", "credentials"],
  [".cargo", "credentials.toml"],
];

const SENSITIVE_HOME_SQLITE_FILES: ReadonlyArray<ReadonlyArray<string>> = [
  [".alstead", "workshop", "userdata", "statev2.sqlite"],
  [".alstead", "workshop", "dev", "statev2.sqlite"],
  [".alstead", "userdata", "statev2.sqlite"],
  [".alstead", "dev", "statev2.sqlite"],
  [".haven", "userdata", "statev2.sqlite"],
  [".haven", "dev", "statev2.sqlite"],
];

const SENSITIVE_SYSTEM_DIRECTORIES: ReadonlyArray<string> = [
  "/etc/sudoers.d",
  "/private/etc/sudoers.d",
  "/Library/Keychains",
  "/System/Library/Keychains",
];

const SENSITIVE_SYSTEM_FILES: ReadonlyArray<string> = [
  "/etc/passwd",
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/master.passwd",
  "/etc/sudoers",
  "/private/etc/passwd",
  "/private/etc/shadow",
  "/private/etc/gshadow",
  "/private/etc/master.passwd",
  "/private/etc/sudoers",
  "/proc/kcore",
];

const SENSITIVE_PROC_FILE_PATTERN = /^\/proc\/[^/]+\/(?:environ|mem|maps)$/i;
const SQLITE_SIDEFILE_SUFFIXES = ["", "-wal", "-shm", "-journal", ".bak"] as const;

export function hasGitMetadataSegment(segments: ReadonlyArray<string>): boolean {
  return segments.some((segment) => segment.toLowerCase() === ".git");
}

export function hasGitMetadataInPath(candidatePath: string): boolean {
  return hasGitMetadataSegment(
    candidatePath.split(/[\\/]+/).filter((segment) => segment.length > 0),
  );
}

const isCaseInsensitivePlatform = (platform: NodeJS.Platform): boolean =>
  platform === "win32" || platform === "darwin";

export function makeSensitiveHostPathChecker(options: {
  readonly path: Path.Path;
  readonly serverConfigOption: Option.Option<ServerConfig.ServerConfig["Service"]>;
}) {
  const { path, serverConfigOption } = options;

  const normalizeComparablePath = (candidate: string, caseInsensitive: boolean): string => {
    const resolved = path.resolve(candidate);
    return caseInsensitive ? resolved.toLowerCase() : resolved;
  };

  const isSameOrWithin = (root: string, candidate: string, caseInsensitive: boolean): boolean => {
    const normRoot = normalizeComparablePath(root, caseInsensitive);
    const normCandidate = normalizeComparablePath(candidate, caseInsensitive);
    return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${path.sep}`);
  };

  const tryRealPath = (target: string): Effect.Effect<string | null> =>
    Effect.promise(() => NodeFSP.realpath(target).catch(() => null));

  const collectHomeVariants = Effect.fnUntraced(function* () {
    const rawHome = yield* HostProcess.HomeDirectory;
    const variants = new Set<string>([path.resolve(rawHome)]);
    const realHome = yield* tryRealPath(rawHome);
    if (realHome !== null) variants.add(path.resolve(realHome));
    return [...variants];
  });

  const collectConfiguredSensitiveTargets = Effect.fnUntraced(function* () {
    const dirs = new Set<string>();
    const files = new Set<string>();
    if (Option.isSome(serverConfigOption)) {
      const cfg = serverConfigOption.value;
      const rawSecrets = path.resolve(cfg.secretsDir);
      dirs.add(rawSecrets);
      const realSecrets = yield* tryRealPath(rawSecrets);
      if (realSecrets !== null) dirs.add(path.resolve(realSecrets));

      const rawDbDir = path.dirname(path.resolve(cfg.dbPath));
      const realDbDir = yield* tryRealPath(rawDbDir);
      const dbBase = path.basename(cfg.dbPath);
      for (const suffix of SQLITE_SIDEFILE_SUFFIXES) {
        files.add(path.join(rawDbDir, `${dbBase}${suffix}`));
        if (realDbDir !== null) {
          files.add(path.join(realDbDir, `${dbBase}${suffix}`));
        }
      }
    }
    return { dirs: [...dirs], files: [...files] };
  });

  const isSensitiveHostPath = Effect.fnUntraced(function* (candidatePath: string) {
    if (candidatePath.includes("\0")) return true;
    const caseInsensitive = isCaseInsensitivePlatform(yield* HostProcess.Platform);
    const normalized = path.resolve(candidatePath);
    const posixNormalized = normalized.replaceAll("\\", "/");
    if (SENSITIVE_PROC_FILE_PATTERN.test(posixNormalized)) {
      return true;
    }
    const normCandidate = normalizeComparablePath(normalized, caseInsensitive);
    for (const sysFile of SENSITIVE_SYSTEM_FILES) {
      if (normalizeComparablePath(sysFile, caseInsensitive) === normCandidate) {
        return true;
      }
    }
    for (const sysDir of SENSITIVE_SYSTEM_DIRECTORIES) {
      if (isSameOrWithin(sysDir, normalized, caseInsensitive)) {
        return true;
      }
    }

    const homeVariants = yield* collectHomeVariants();
    const normParent = normalizeComparablePath(path.dirname(normalized), caseInsensitive);
    const lowerBase = path.basename(normalized).toLowerCase();

    for (const home of homeVariants) {
      for (const segments of SENSITIVE_HOME_DIRECTORIES) {
        if (isSameOrWithin(path.join(home, ...segments), normalized, caseInsensitive)) {
          return true;
        }
      }
      for (const segments of SENSITIVE_HOME_FILES) {
        if (
          normalizeComparablePath(path.join(home, ...segments), caseInsensitive) === normCandidate
        ) {
          return true;
        }
      }
      // Also deny any `~/.cargo/credentials*` variant (e.g. credentials, credentials.toml, credentials.bak).
      const cargoDirNorm = normalizeComparablePath(path.join(home, ".cargo"), caseInsensitive);
      if (normParent === cargoDirNorm && lowerBase.startsWith("credentials")) {
        return true;
      }
      for (const segments of SENSITIVE_HOME_SQLITE_FILES) {
        const base = path.join(home, ...segments);
        for (const suffix of SQLITE_SIDEFILE_SUFFIXES) {
          if (normalizeComparablePath(`${base}${suffix}`, caseInsensitive) === normCandidate) {
            return true;
          }
        }
        const sqliteParentNorm = normalizeComparablePath(path.dirname(base), caseInsensitive);
        const sqliteBaseLower = path.basename(base).toLowerCase();
        if (
          normParent === sqliteParentNorm &&
          (lowerBase.startsWith(`${sqliteBaseLower}.bak`) ||
            lowerBase.startsWith(`${sqliteBaseLower}-bak`))
        ) {
          return true;
        }
      }
    }

    const configured = yield* collectConfiguredSensitiveTargets();
    for (const dir of configured.dirs) {
      if (isSameOrWithin(dir, normalized, caseInsensitive)) {
        return true;
      }
    }
    for (const file of configured.files) {
      if (normalizeComparablePath(file, caseInsensitive) === normCandidate) {
        return true;
      }
    }

    return false;
  });

  return { isSensitiveHostPath, tryRealPath };
}
