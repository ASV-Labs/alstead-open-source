import { tokenizeCliArgs } from "@alstead/shared/cliArgs";

const ALSTEAD_CODEX_LAUNCH_ARGS_ENV = "ALSTEAD_CODEX_LAUNCH_ARGS";

export const resolveCodexLaunchArgs = (
  launchArgs?: string,
  environment: NodeJS.ProcessEnv = process.env,
) => environment[ALSTEAD_CODEX_LAUNCH_ARGS_ENV]?.trim() || launchArgs?.trim() || "";

const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> => tokenizeCliArgs(launchArgs);

export const codexAppServerArgs = (launchArgs?: string) => [
  "app-server",
  ...codexLaunchArgv(launchArgs),
];

// `codex exec` takes config and feature flags plus the local model provider
// flags, so background writing runs on the same model provider as chat.
const EXEC_SWITCHES = new Set(["--strict-config", "--oss"]);
const EXEC_VALUE_FLAGS = new Set([
  "--config",
  "-c",
  "--enable",
  "--disable",
  "--local-provider",
  "--profile",
  "-p",
]);
const EXEC_INLINE_PREFIXES = [...EXEC_VALUE_FLAGS].map((flag) => `${flag}=`);

export const codexExecLaunchArgs = (launchArgs?: string) => {
  const args = codexLaunchArgv(launchArgs);
  const execArgs: Array<string> = [];

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;

    if (EXEC_SWITCHES.has(arg)) {
      execArgs.push(arg);
    } else if (EXEC_VALUE_FLAGS.has(arg)) {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        execArgs.push(arg, value);
        index++;
      }
    } else if (EXEC_INLINE_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
      execArgs.push(arg);
    }
  }

  return execArgs;
};
