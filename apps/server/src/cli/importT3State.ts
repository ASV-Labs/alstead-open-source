/**
 * `haven import-t3-state` - one-time copy of T3 Code's conversations and
 * settings into a fresh Haven home. T3 Code's home is opened read-only and
 * never changed. Signing keys and the environment ID are not copied, so Haven
 * and T3 Code never accept each other's sessions; devices pair with Haven anew.
 */
import * as NodeSqlite from "node:sqlite";

import { T3_HOME_DIR_NAME } from "@t3tools/shared/havenHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { WorkshopHomeConfig, resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";

/** Databases copied as consistent snapshots, V2 first. */
const DATABASES = ["statev2.sqlite", "state.sqlite"] as const;
/** Plain files copied as they are. Secrets and the environment ID stay behind. */
const FILES = ["settings.json", "keybindings.json"] as const;

export class ImportT3StateError extends Schema.TaggedError<ImportT3StateError>()(
  "ImportT3StateError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.reason;
  }
}

export interface ImportT3StateResult {
  readonly copied: ReadonlyArray<string>;
}

/** Copies T3 Code's `<from>/userdata` into a Haven home that has no state yet. */
export const importT3State = Effect.fn("cli.import_t3_state")(function* (input: {
  readonly from: string;
  readonly to: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceDir = path.join(input.from, "userdata");
  const destinationDir = path.join(input.to, "userdata");
  const fail = (reason: string, cause?: unknown) =>
    new ImportT3StateError(cause === undefined ? { reason } : { reason, cause });

  if (!(yield* fs.exists(sourceDir))) {
    return yield* fail(`No T3 Code data at ${sourceDir}.`);
  }
  const [canonicalSource, canonicalDestination] = yield* Effect.all([
    fs.realPath(input.from),
    fs.realPath(input.to).pipe(Effect.orElseSucceed(() => path.resolve(input.to))),
  ]);
  if (canonicalSource === canonicalDestination) {
    return yield* fail("The T3 Code home and the Workshop home are the same directory.");
  }
  for (const database of DATABASES) {
    if (yield* fs.exists(path.join(destinationDir, database))) {
      return yield* fail(
        `Alstead Workshop already has data at ${destinationDir}. Import only into a fresh Workshop home.`,
      );
    }
  }
  yield* fs.makeDirectory(destinationDir, { recursive: true });

  const copied: Array<string> = [];
  for (const database of DATABASES) {
    const sourcePath = path.join(sourceDir, database);
    if (!(yield* fs.exists(sourcePath))) continue;
    const destinationPath = path.join(destinationDir, database);
    yield* Effect.gen(function* () {
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: destinationDir,
        prefix: ".t3-import-",
      });
      const snapshotPath = path.join(staging, database);
      // A read-only handle and SQLite's backup API give a consistent copy even
      // while T3 Code is running, and never write to its database. Opening a
      // WAL database still creates its -wal and -shm files, so when T3 Code
      // has none open (nothing is writing) the source is opened immutable.
      const walOpen = yield* fs.exists(`${sourcePath}-wal`);
      yield* Effect.tryPromise(async () => {
        const source = new NodeSqlite.DatabaseSync(
          walOpen ? sourcePath : new URL(`file:${sourcePath}?immutable=1`),
          { readOnly: true },
        );
        try {
          await NodeSqlite.backup(source, snapshotPath);
        } finally {
          source.close();
        }
      });
      // Publish only a complete snapshot, and never over an existing file.
      yield* fs.link(snapshotPath, destinationPath);
    }).pipe(
      Effect.scoped,
      Effect.mapError((cause) => fail(`Could not copy ${sourcePath}.`, cause)),
    );
    copied.push(database);
  }
  for (const file of FILES) {
    const sourcePath = path.join(sourceDir, file);
    const destinationPath = path.join(destinationDir, file);
    if (!(yield* fs.exists(sourcePath)) || (yield* fs.exists(destinationPath))) continue;
    yield* fs.copyFile(sourcePath, destinationPath);
    copied.push(file);
  }
  return { copied } satisfies ImportT3StateResult;
});

const fromFlag = Flag.String("from").pipe(
  Flag.withDescription(`T3 Code data directory to copy from (default ~/${T3_HOME_DIR_NAME}).`),
  Flag.optional,
);

export const importT3StateCommand = Command.make("import-t3-state", {
  from: fromFlag,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Copy T3 Code's conversations and settings into a fresh Workshop home, once. T3 Code's data is read, never changed.",
  ),
  Command.withHandler(({ from, baseDir }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* HostProcess.HomeDirectory;
      const envHome = yield* WorkshopHomeConfig;
      const to = yield* resolveBaseDir(Option.getOrUndefined(baseDir) ?? envHome);
      const source = Option.getOrElse(from, () => path.join(home, T3_HOME_DIR_NAME));
      const result = yield* importT3State({ from: source, to });
      yield* Console.log(
        result.copied.length === 0
          ? `Nothing to copy from ${source}.`
          : `Copied ${result.copied.join(", ")} into ${to}. Start Alstead Workshop and pair your devices again; signing keys were not copied.`,
      );
    }),
  ),
);
