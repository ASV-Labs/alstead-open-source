import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

/** Room to approve on a phone and switch back; the CLI waits for the code meanwhile. */
const CLAUDE_AUTH_TIMEOUT_MS = 600_000;
const LINK_TIMEOUT = Duration.seconds(60);
const TRANSCRIPT_LIMIT = 16_384;
const CODE_FIELD = "code";

// `claude auth login` with pipes prints plain text; strip OSC 8 links and
// colors anyway, in case a future CLI decorates the line regardless.
// eslint-disable-next-line no-control-regex -- terminal sequences start with ESC.
const OSC_SEQUENCE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex -- terminal sequences start with ESC.
const CSI_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const URL_LINE = /(https:\/\/[^\s"'<>]+)\r?\n/g;

/**
 * The authorize link from `claude auth login` output, once its whole line has
 * arrived. The CLI prints the manual (code-paste) link, so the browser that
 * opens it may be on any device.
 */
export function parseClaudeLoginUrl(output: string): string | undefined {
  const text = output.replace(OSC_SEQUENCE, "").replace(CSI_SEQUENCE, "");
  for (const match of text.matchAll(URL_LINE)) {
    const candidate = match[1]!;
    if (candidate.length > 16_384 || !URL.canParse(candidate)) continue;
    if (new URL(candidate).pathname.endsWith("/oauth/authorize")) return candidate;
  }
  return undefined;
}

/**
 * The code page shows `code#state`, and the CLI ignores a line without both
 * halves, so reject it here where the user can still fix the paste.
 */
export function normalizeClaudeLoginCode(value: string): string | undefined {
  const code = value.trim();
  return code.length <= 4_096 && /^[^\s#]+#[^\s#]+$/.test(code) ? code : undefined;
}

/** Credentials and backend switches Claude Code uses instead of its own sign-in. */
const EXTERNAL_CREDENTIAL_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;
const EXTERNAL_BACKEND_SWITCHES = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

export const claudeUsesExternalCredentials = (environment: NodeJS.ProcessEnv): boolean =>
  EXTERNAL_CREDENTIAL_KEYS.some((key) => (environment[key]?.trim() ?? "") !== "") ||
  EXTERNAL_BACKEND_SWITCHES.some((key) =>
    ["1", "true", "yes", "on"].includes(environment[key]?.trim().toLowerCase() ?? ""),
  );

export interface ClaudeLoginProcess {
  /** stdout and stderr text, in arrival order per stream. */
  readonly output: Stream.Stream<string>;
  readonly writeLine: (line: string) => Effect.Effect<void, ProviderSetupError>;
  readonly exitCode: Effect.Effect<number, ProviderSetupError>;
}

/**
 * Runs `claude auth login` with the instance's binary and environment. Pipes,
 * not a PTY: the CLI then prints the link as plain text and reads the pasted
 * code as a line from stdin. The process ends with its scope.
 */
export const spawnClaudeLogin = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
}): Effect.Effect<
  ClaudeLoginProcess,
  ProviderSetupError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const failure = (operation: string, detail: string, cause?: unknown) =>
      new ProviderSetupError({ instanceId: input.instanceId, operation, detail, cause });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // The user opens the link from whichever device they are on. Without this
    // the CLI would also open a browser tab on the server's machine.
    const env = { ...input.environment, BROWSER: "true" };
    const spawnCommand = yield* resolveSpawnCommand(input.binaryPath, ["auth", "login"], { env });
    // Scope release signals the process group and waits for it to exit.
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: input.cwd,
          env,
          shell: spawnCommand.shell,
          stdin: { stream: "pipe", endOnDone: false },
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: Duration.seconds(2),
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          failure(
            "start",
            "Could not run Claude Code on this environment. Check its install.",
            cause,
          ),
        ),
      );
    return {
      output: Stream.merge(
        child.stdout.pipe(Stream.decodeText()),
        child.stderr.pipe(Stream.decodeText()),
      ).pipe(Stream.catch(() => Stream.empty)),
      writeLine: (line) =>
        Stream.run(Stream.encodeText(Stream.make(`${line}\n`)), child.stdin).pipe(
          Effect.mapError((cause) =>
            failure("respond", "Claude sign-in is no longer running. Start sign-in again.", cause),
          ),
        ),
      exitCode: child.exitCode.pipe(
        Effect.map(Number),
        Effect.mapError((cause) =>
          failure("start", "Claude sign-in stopped unexpectedly. Start sign-in again.", cause),
        ),
      ),
    } satisfies ClaudeLoginProcess;
  });

/**
 * In-app Claude sign-in. The user opens Claude's link on any device and pastes
 * the code it shows; the CLI stores the credential in its own config dir, and
 * the provider's auth-status probe confirms it.
 */
export const makeClaudeAuth = Effect.fn("makeClaudeAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** Instances sharing a Claude config dir share one sign-in. */
  readonly credentialKey: string;
  readonly login: Effect.Effect<ClaudeLoginProcess, ProviderSetupError, Scope.Scope>;
  readonly logout: Effect.Effect<void, ProviderSetupError>;
  /** Re-probe the provider; true when Claude reports a signed-in account. */
  readonly verify: Effect.Effect<boolean>;
  readonly timeoutMs?: number;
}) {
  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });

  const authenticate = (_methodId: string, context: ProviderAuthFlow.ProviderAuthFlowContext) =>
    Effect.gen(function* () {
      const login = yield* options.login;
      const link = yield* Deferred.make<string>();
      const exited = yield* Deferred.make<number, ProviderSetupError>();
      let transcript = "";
      yield* login.output.pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            transcript = (transcript + chunk).slice(-TRANSCRIPT_LIMIT);
            const url = parseClaudeLoginUrl(transcript);
            if (url) Deferred.doneUnsafe(link, Exit.succeed(url));
          }),
        ),
        Effect.forkScoped,
      );
      yield* login.exitCode.pipe(
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(exited, exit)),
        Effect.forkScoped,
      );

      const first = yield* Effect.raceFirst(
        Deferred.await(link).pipe(Effect.map((url) => ({ url }) as const)),
        Deferred.await(exited).pipe(Effect.map((code) => ({ code }) as const)),
      ).pipe(
        Effect.timeoutOrElse({
          duration: LINK_TIMEOUT,
          orElse: () =>
            Effect.fail(
              failure("start", "Claude Code did not show a sign-in link. Start sign-in again."),
            ),
        }),
      );

      let submitted = false;
      if ("url" in first) {
        yield* context.setInteraction(
          {
            type: "credentials",
            id: CODE_FIELD,
            fields: [{ name: CODE_FIELD, label: "Code from claude.com", secret: false }],
          },
          (response) =>
            Effect.gen(function* () {
              if (response.type !== "credentials") return;
              const code = normalizeClaudeLoginCode(response.values[CODE_FIELD] ?? "");
              if (!code)
                return yield* failure(
                  "respond",
                  "Paste the whole code from claude.com, including the part after #.",
                );
              yield* login.writeLine(code);
              submitted = true;
              yield* context.verifying;
            }),
          undefined,
          {
            url: first.url,
            message: "Open the Claude sign-in page, approve access, then paste the code it shows.",
          },
        );
      }

      const code = "code" in first ? first.code : yield* Deferred.await(exited);
      if (code !== 0)
        return yield* failure(
          "start",
          submitted
            ? "Claude did not accept that code. Start sign-in again and paste the new code."
            : "Claude sign-in stopped before it finished. Start sign-in again.",
        );
      yield* context.verifying;
      if (!(yield* options.verify))
        return yield* failure(
          "verify",
          "Claude finished signing in, but Alstead Workshop could not confirm the account. Try again.",
        );
    });

  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods: Effect.succeed([
      { id: "claudeai", name: "Claude account", description: null, type: "agent" as const },
    ]),
    authenticate,
    logout: options.logout.pipe(Effect.andThen(options.verify), Effect.as("Signed out of Claude.")),
    timeoutMs: options.timeoutMs ?? CLAUDE_AUTH_TIMEOUT_MS,
  });
});

/** `claude auth logout` for the instance's binary and environment. */
export const runClaudeLogout = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
}): Effect.Effect<void, ProviderSetupError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawnCommand = yield* resolveSpawnCommand(input.binaryPath, ["auth", "logout"], {
      env: input.environment,
    });
    const code = yield* spawner
      .exitCode(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: input.cwd,
          env: input.environment,
          shell: spawnCommand.shell,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(Effect.timeout(Duration.seconds(30)));
    if (Number(code) !== 0) return yield* Effect.fail(undefined);
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "logout",
          detail: "Could not sign out of Claude. Try again.",
          cause,
        }),
    ),
  );
