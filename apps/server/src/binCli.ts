import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import { Argument, Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as NetService from "@alstead/shared/Net";
import packageJson from "../package.json" with { type: "json" };
import {
  acpMcpBridgeCommand,
  acpMcpCallCommand,
  mcpBridgeCommand,
  mcpCallCommand,
} from "./cli/acpMcpBridge.ts";
import { authCommand } from "./cli/auth.ts";
import { appCommand } from "./cli/app.ts";
import { browserCommand } from "./cli/browser.ts";
import { connectCommand, connectSignInOnlyCommand } from "./cli/connect.ts";
import { pairCommand } from "./cli/pair.ts";
import { hasAlsteadSignInConfig, hasCloudPublicConfig } from "./cloud/publicConfig.ts";
import { sharedServerCommandFlags } from "./cli/config.ts";
import { projectCommand } from "./cli/project.ts";
import { runDefaultServerCommand, serveCommand, startCommand } from "./cli/server.ts";
import { updateCommand } from "./cli/update.ts";
import { uninstallCommand } from "./cli/uninstall.ts";
import { serviceLauncherCommand } from "./cli/serviceLauncher.ts";
import { speechWorkerCommand } from "./cli/speechWorker.ts";
import { claudeHistoryCommand } from "./cli/claudeHistory.ts";
import { sshHelperCommand } from "./cli/sshHelper.ts";
import { serviceCommand } from "./cli/service.ts";
import { servicePreflightCommand } from "./cli/servicePreflight.ts";
import { themeCommand } from "./cli/theme.ts";
import { traceCommand } from "./cli/trace.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NetService.layer);

const connectPublicConfigMissingMessage =
  "Sign in with Alstead is unavailable in the CLI: this build has no ALSTEAD_AUTH_URL and ALSTEAD_CLI_CLIENT_ID.";

class ConnectPublicConfigMissingError extends CliError.UserError {
  override get message() {
    return connectPublicConfigMissingMessage;
  }
}

const connectUnavailableCommand = Command.make("connect", {
  command: Argument.String("command").pipe(Argument.variadic),
}).pipe(
  Command.withDescription(
    "Managed remote access is unavailable in builds without public configuration.",
  ),
  Command.unlisted,
  Command.withHandler(() =>
    Effect.fail(
      new CliError.ShowHelp({
        commandPath: ["alstead", "connect"],
        errors: [new ConnectPublicConfigMissingError({ cause: connectPublicConfigMissingMessage })],
      }),
    ),
  ),
);

/**
 * Which `connect` a build offers: the full managed-remote-access command when a relay is
 * configured, sign in and out only when just Sign in with Alstead is, otherwise a refusal.
 */
export function connectCommandFor({
  cloudEnabled,
  signInEnabled,
}: {
  readonly cloudEnabled: boolean;
  readonly signInEnabled: boolean;
}) {
  if (cloudEnabled) return connectCommand;
  return signInEnabled ? connectSignInOnlyCommand : connectUnavailableCommand;
}

export const makeCli = ({
  cloudEnabled = hasCloudPublicConfig,
  signInEnabled = hasAlsteadSignInConfig,
} = {}) =>
  Command.make("alstead", { ...sharedServerCommandFlags }).pipe(
    Command.withDescription("Run the Alstead Workshop server."),
    Command.withHandler(runDefaultServerCommand),
    Command.withSubcommands([
      Command.make("help").pipe(
        Command.withDescription("Show command help."),
        Command.withHandler(() =>
          Effect.fail(new CliError.ShowHelp({ commandPath: ["alstead"], errors: [] })),
        ),
      ),
      acpMcpBridgeCommand,
      acpMcpCallCommand,
      mcpBridgeCommand,
      mcpCallCommand,
      startCommand,
      serveCommand,
      appCommand,
      pairCommand,
      authCommand,
      browserCommand,
      projectCommand,
      serviceCommand,
      updateCommand,
      uninstallCommand,
      serviceLauncherCommand,
      claudeHistoryCommand,
      speechWorkerCommand,
      sshHelperCommand,

      servicePreflightCommand,
      themeCommand,
      traceCommand,
      connectCommandFor({ cloudEnabled, signInEnabled }),
    ]),
  );

export const cli = makeCli();

export function hasVerboseLogLevelArg(args: ReadonlyArray<string>): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--log-level") {
      const value = args[i + 1]?.toLowerCase();
      if (value === "debug" || value === "trace" || value === "all") return true;
      i += 1;
      continue;
    }
    if (arg.startsWith("--log-level=")) {
      const value = arg.slice("--log-level=".length).toLowerCase();
      if (value === "debug" || value === "trace" || value === "all") return true;
    }
  }
  return false;
}

export function resolveCliExitCode(
  exit: Exit.Exit<unknown, unknown>,
  options: { readonly receivedSigterm: boolean },
): number {
  if (Exit.isSuccess(exit)) return 0;
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return options.receivedSigterm ? 0 : 130;
  }
  let code = 1;
  Runtime.defaultTeardown(exit, (resolved) => {
    code = resolved;
  });
  return code;
}

export function formatCliFailure(
  cause: Cause.Cause<unknown>,
  options: { readonly verbose: boolean },
): string | undefined {
  if (Cause.hasInterruptsOnly(cause)) return undefined;
  if (options.verbose || Cause.hasDies(cause)) {
    return Cause.pretty(cause);
  }
  const error = Cause.findErrorOption(cause);
  if (Option.isSome(error)) {
    const value = error.value;
    if (CliError.isCliError(value)) {
      return value.message;
    }
    if (value instanceof Error && value.message.length > 0) {
      return value.message;
    }
    return String(value);
  }
  return Cause.pretty(cause);
}

export function runCli() {
  let receivedSigterm = false;
  const onSigterm = () => {
    receivedSigterm = true;
  };
  const verbose = hasVerboseLogLevelArg(process.argv.slice(2));
  process.once("SIGTERM", onSigterm);
  Command.run(cli, { version: packageJson.version }).pipe(
    Effect.scoped,
    Effect.provide(layerCliRuntime),
    NodeRuntime.runMain({
      disableErrorReporting: true,
      teardown: (exit, onExit) => {
        process.removeListener("SIGTERM", onSigterm);
        if (Exit.isFailure(exit)) {
          const formatted = formatCliFailure(exit.cause, { verbose });
          if (formatted !== undefined) {
            process.stderr.write(`${formatted}\n`);
          }
        }
        onExit(resolveCliExitCode(exit, { receivedSigterm }));
      },
    }),
  );
}
