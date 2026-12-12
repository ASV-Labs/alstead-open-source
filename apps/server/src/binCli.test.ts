import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { connectCommandFor, makeCli } from "./binCli.ts";
import { connectCommand, connectSignInOnlyCommand } from "./cli/connect.ts";

const run = (cli: ReturnType<typeof makeCli>, args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
      ),
    ),
    Effect.exit,
  );

/** True when the CLI refused the arguments as unknown, rather than running anything. */
const refusedAsUnknown = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) return false;
  const error = Cause.squash(exit.cause);
  return CliError.isCliError(error) && error._tag === "ShowHelp" && error.errors.length > 0;
};

it.effect("a sign-in-only build offers login and logout but no remote-access commands", () =>
  Effect.gen(function* () {
    const signInOnly = makeCli({ cloudEnabled: false, signInEnabled: true });
    const full = makeCli({ cloudEnabled: true, signInEnabled: true });
    for (const remoteOnly of ["link", "publish", "unlink", "status"]) {
      // The subcommand exists in a relay build...
      assert.isTrue(Exit.isSuccess(yield* run(full, ["connect", remoteOnly, "--help"])));
      // ...and a sign-in-only build refuses it without running anything.
      assert.isTrue(
        refusedAsUnknown(yield* run(signInOnly, ["connect", remoteOnly])),
        `connect ${remoteOnly} must be refused`,
      );
    }
    assert.isTrue(Exit.isSuccess(yield* run(signInOnly, ["connect", "login", "--help"])));
    assert.isTrue(Exit.isSuccess(yield* run(signInOnly, ["connect", "logout", "--help"])));
  }),
);

it.effect("a build with a relay keeps the full connect command", () =>
  Effect.gen(function* () {
    assert.strictEqual(
      connectCommandFor({ cloudEnabled: true, signInEnabled: true }),
      connectCommand,
    );
    const cli = makeCli({ cloudEnabled: true, signInEnabled: true });
    assert.isTrue(Exit.isSuccess(yield* run(cli, ["connect", "link", "--help"])));
  }),
);

it.effect("a build without Alstead refuses connect entirely", () =>
  Effect.gen(function* () {
    assert.notStrictEqual(
      connectCommandFor({ cloudEnabled: false, signInEnabled: false }),
      connectSignInOnlyCommand,
    );
    const cli = makeCli({ cloudEnabled: false, signInEnabled: false });
    assert.isTrue(Exit.isFailure(yield* run(cli, ["connect", "login"])));
  }),
);
