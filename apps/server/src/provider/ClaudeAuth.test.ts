import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import {
  claudeUsesExternalCredentials,
  makeClaudeAuth,
  normalizeClaudeLoginCode,
  parseClaudeLoginUrl,
  runClaudeLogout,
  spawnClaudeLogin,
} from "./ClaudeAuth.ts";

const instanceId = ProviderInstanceId.make("claude-auth-test");
const AUTHORIZE_URL =
  "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e" +
  "&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback" +
  "&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference+user%3Asessions%3Aclaude_code+user%3Amcp_servers+user%3Afile_upload+user%3Aplugins" +
  "&code_challenge=Vh0n1QmVpT3a9nI6v3oG2QW7Zc0yR5u8kLbXJdE4sFo&code_challenge_method=S256" +
  "&state=Kx7pQ2rT9wYb3Lm6Nc8Vd1Fg4Hj0Zs5Aq2We7Rt9Uy4";

describe("parseClaudeLoginUrl", () => {
  it("reads the link `claude auth login` prints", () => {
    const output =
      "Opening browser to sign in…\n" +
      `If the browser didn't open, visit: ${AUTHORIZE_URL}\n` +
      "Paste code here if prompted > ";
    assert.strictEqual(parseClaudeLoginUrl(output), AUTHORIZE_URL);
  });

  it("waits for the whole line and ignores links that are not an authorize page", () => {
    const partial = `If the browser didn't open, visit: ${AUTHORIZE_URL.slice(0, 120)}`;
    assert.isUndefined(parseClaudeLoginUrl(partial));
    assert.isUndefined(parseClaudeLoginUrl("See https://code.claude.com/docs/en/setup\n"));
  });

  it("unwraps terminal hyperlinks and colors", () => {
    const linked = `\x1b]8;;${AUTHORIZE_URL}\x07\x1b[94m${AUTHORIZE_URL}\x1b[39m\x1b]8;;\x07`;
    assert.strictEqual(
      parseClaudeLoginUrl(`If the browser didn't open, visit: ${linked}\r\n`),
      AUTHORIZE_URL,
    );
  });
});

describe("normalizeClaudeLoginCode", () => {
  it("accepts the code#state the code page shows, trimmed", () => {
    assert.strictEqual(normalizeClaudeLoginCode("  abc-123_x#st.ate~9 \n"), "abc-123_x#st.ate~9");
  });

  it("rejects pastes Claude would ignore", () => {
    for (const value of ["", "abc", "abc#", "#state", "ab c#state", "abc#sta\nte"]) {
      assert.isUndefined(normalizeClaudeLoginCode(value), value);
    }
  });
});

describe("claudeUsesExternalCredentials", () => {
  it("treats keys and enabled backend switches as credentials that outrank sign-in", () => {
    assert.isFalse(claudeUsesExternalCredentials({ ANTHROPIC_API_KEY: " ", HOME: "/home/a" }));
    assert.isFalse(claudeUsesExternalCredentials({ CLAUDE_CODE_USE_BEDROCK: "0" }));
    assert.isTrue(claudeUsesExternalCredentials({ ANTHROPIC_API_KEY: "sk-ant-test" }));
    assert.isTrue(claudeUsesExternalCredentials({ CLAUDE_CODE_USE_VERTEX: "true" }));
  });
});

/** The fixture copies the CLI's output and stdin handling; see its header. */
const makeHarness = (options: { readonly mode?: "broken"; readonly verified?: boolean } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-auth-" });
    const record = path.join(dir, "record.jsonl");
    const binaryPath = yield* path.fromFileUrl(
      new URL("./testing/ClaudeAuthLogin.fixture.mjs", import.meta.url),
    );
    const commandInput = {
      instanceId,
      binaryPath,
      cwd: dir,
      environment: {
        ...process.env,
        CLAUDE_CONFIG_DIR: path.join(dir, "claude"),
        T3_CLAUDE_LOGIN_RECORD: record,
        ...(options.mode ? { T3_CLAUDE_LOGIN_MODE: options.mode } : {}),
      },
    };
    let verifications = 0;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const withSpawner = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const controller = yield* makeClaudeAuth({
      instanceId,
      credentialKey: `claude:home:${dir}`,
      login: spawnClaudeLogin(commandInput).pipe(withSpawner),
      logout: runClaudeLogout(commandInput).pipe(withSpawner),
      verify: Effect.sync(() => {
        verifications++;
        return options.verified ?? true;
      }),
    });
    const phase = (phase: ProviderAuthState["phase"]) =>
      controller.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === phase),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    const records = fs.readFileString(record).pipe(
      Effect.map((text) =>
        text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      ),
    );
    const respond = (state: ProviderAuthState, code: string) =>
      controller.respond!("owner", {
        instanceId,
        flowId: state.flowId!,
        interactionId: "code",
        response: { type: "credentials", values: { code } },
      });
    return {
      controller,
      phase,
      records,
      respond,
      configDir: commandInput.environment.CLAUDE_CONFIG_DIR,
      verifications: () => verifications,
    };
  });

describe("makeClaudeAuth", () => {
  it.live("shows Claude's link with a code field and signs in with the pasted code", () =>
    Effect.gen(function* () {
      const { controller, phase, records, respond, configDir, verifications } =
        yield* makeHarness();
      yield* controller.start("owner");
      const waiting = yield* phase("waiting");
      assert.strictEqual(waiting.authorizationUrl, AUTHORIZE_URL);
      assert.deepEqual(waiting.interaction, {
        type: "credentials",
        id: "code",
        fields: [{ name: "code", label: "Code from claude.com", secret: false }],
      });
      const [launch] = yield* records;
      assert.deepEqual(launch, {
        args: ["auth", "login"],
        pid: launch!.pid,
        browser: "true",
        configDir,
      });

      const incomplete = yield* respond(waiting, "accepted").pipe(Effect.flip);
      assert.include(incomplete.detail, "including the part after #");
      assert.strictEqual((yield* phase("waiting")).flowId, waiting.flowId);

      yield* respond(waiting, "  accepted#state-1\n");
      const succeeded = yield* phase("succeeded");
      assert.isNull(succeeded.interaction);
      assert.strictEqual(verifications(), 1);
      assert.deepEqual((yield* records).at(-1), { code: "accepted", state: "state-1" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fails a rejected code and starts a fresh login on retry", () =>
    Effect.gen(function* () {
      const { controller, phase, records, respond } = yield* makeHarness();
      yield* controller.start("owner");
      const first = yield* phase("waiting");
      yield* respond(first, "expired#state-1");
      const failed = yield* phase("failed");
      assert.strictEqual(
        failed.message,
        "Claude did not accept that code. Start sign-in again and paste the new code.",
      );
      // The failed attempt's process is gone; a retry spawns another.
      yield* controller.start("owner");
      const second = yield* phase("waiting");
      assert.notStrictEqual(second.flowId, first.flowId);
      const launches = (yield* records).filter((entry) => "args" in entry);
      assert.strictEqual(launches.length, 2);
      assert.notStrictEqual(launches[0]!.pid, launches[1]!.pid);
      yield* respond(second, "accepted#state-2");
      yield* phase("succeeded");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("cancel stops the login process and rejects a late code", () =>
    Effect.gen(function* () {
      const { controller, phase, records, respond } = yield* makeHarness();
      yield* controller.start("owner");
      const waiting = yield* phase("waiting");
      const cancelled = yield* controller.cancel("owner", waiting.flowId!);
      assert.strictEqual(cancelled.phase, "cancelled");
      assert.isNull(cancelled.authorizationUrl);
      const late = yield* respond(waiting, "accepted#state").pipe(Effect.flip);
      assert.strictEqual(late.detail, "This sign-in is no longer active in this client.");
      // Cancel returns after the scope's release has waited for the process.
      const [launch] = yield* records;
      const alive = yield* Effect.try(() => process.kill(launch!.pid as number, 0)).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      assert.isFalse(alive);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reports a login that exits before showing a link", () =>
    Effect.gen(function* () {
      const { controller, phase } = yield* makeHarness({ mode: "broken" });
      yield* controller.start("owner");
      assert.strictEqual(
        (yield* phase("failed")).message,
        "Claude sign-in stopped before it finished. Start sign-in again.",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fails when Claude exits successfully but the status probe disagrees", () =>
    Effect.gen(function* () {
      const { controller, phase, respond } = yield* makeHarness({ verified: false });
      yield* controller.start("owner");
      yield* respond(yield* phase("waiting"), "accepted#state");
      assert.include((yield* phase("failed")).message, "could not confirm the account");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("signs out with `claude auth logout` and re-checks status", () =>
    Effect.gen(function* () {
      const { controller, records, verifications } = yield* makeHarness();
      const state = yield* controller.logout(Effect.void);
      assert.strictEqual(state.message, "Signed out of Claude.");
      assert.deepEqual(((yield* records).at(-1) as { args: unknown }).args, ["auth", "logout"]);
      assert.strictEqual(verifications(), 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
