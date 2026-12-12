# MCP tool use

Replays small fake threads on Pi, OpenCode and Codex (and, when you name a hosted model, Claude Code) and checks how the agent uses Alstead Workshop's MCP tools: delegation, threads, pull requests, previews, devices, secrets and scheduling. Each case reproduces a real mistake an agent made.

The model sees what it sees in Workshop. A trimmed capture of a real harness turn supplies the harness prompt and native tools. Workshop's instructions, tool descriptions and schemas come from this checkout. A model plays the computer the agent works on, so nothing runs on your machine.

The eval targets a local model server by default and calls nothing else. A hosted model runs only when you name it.

## Run on a Mac with Ollama

One-time setup, from the repo root:

```sh
vp i
ollama pull qwen3-coder:30b
```

Start Ollama with a context window large enough for a harness prompt. Ollama's default silently truncates prompts, which wrecks every number this eval reports. Codex's first request alone is about 136,000 characters (all 83 Workshop tools as plain functions, roughly 35,000 tokens) before the case and its steps, so use 65536 for every harness; Pi's and OpenCode's first requests are far smaller, and one window for all three keeps the runs comparable:

```sh
OLLAMA_CONTEXT_LENGTH=65536 ollama serve
```

`ollama ps` shows the context each loaded model got. `--harness-report --case <id>` prints each harness's first request size without calling the server.

Then, from `evals/`, one command per harness. `--base-url` is the model server address and `--model` is a model it serves:

```sh
pnpm mcp-tool-use --harness pi       --base-url http://localhost:11434/v1 --model qwen3-coder:30b --tool-profile full
pnpm mcp-tool-use --harness opencode --base-url http://localhost:11434/v1 --model qwen3-coder:30b --tool-profile full
pnpm mcp-tool-use --harness codex    --base-url http://localhost:11434/v1 --model qwen3-coder:30b --tool-profile full
```

Codex speaks the Responses API, so its run needs a model server with `/v1/responses`, which Ollama has from v0.13.3 (stateless requests only, which is what the eval sends); update Ollama if that returns 404. Start with `--case review-round-uses-thread-send --samples 1` to check the setup, and `--dry-run` to print the request bodies without calling the server.

Each run writes `runs/<time>-<harness>-<profile>/` (or `--out <dir>`):

- `results.jsonl`: one row per sample, with its transcript, grades and metrics.
- `summary.md`: pass rates per case and the run's totals.
- `report.json` and `report.md`: prompt tokens (first request and per model call), tool-call validity (valid share, and calls with arguments that are not JSON, a tool the harness has not declared at that point, such as one of Pi's deferred tools before `tool_search` loads it or one the tool profile leaves out, arguments the schema rejects, or a code cell that does not parse), empty replies (output tokens but no text or tool call) and time to first token, for this harness and tool profile.

To put several runs side by side, and compare full and lean for each harness and model:

```sh
pnpm mcp-tool-use:report runs/<pi-full> runs/<pi-lean> runs/<opencode-full> ... --out runs/report
```

The comparison uses only the cases both runs finished, each case weighted the same: a lean run skips cases whose prior turns call a tool it leaves out, and adaptive sampling gives some cases a third sample. It says lean holds only when its first request has fewer prompt tokens and its share of valid tool calls is no lower than full's, and it says too few samples when fewer than 5 cases are shared or either side made fewer than 30 tool calls. It shows sample counts, tool-call counts and the per-case range of the token change. Compare runs of the same model, shell model and model server (with the same context window), and pass the same `--samples` to both, such as `--samples 3`.

Flags:

- `--harness <pi|opencode|codex>`: the harness that replays the cases. Unset, a local model runs on Pi.
- `--tool-profile <full|lean>`: which Workshop tools and instructions the agent sees. See [Tool profiles](#tool-profiles).
- `--effort <low|medium|high|xhigh|max>`: ask the model to reason at that effort. Unset, no reasoning effort is sent, as Workshop sends none for a model server model registered without efforts. Pass it only for a model that reasons, such as `gpt-oss:20b`: Ollama rejects an effort for a model without thinking. With it, the computer's model reasons at low effort.
- `--shell-model <id>`: the model that plays the computer. Unset, the agent's own model on the same server. A different model on the same Ollama can make it swap models between the agent's and the computer's calls, and the load time then counts as time to first token.
- `--case <ids>`, `--cases <file.ndjson>`, `--samples <n>` (default 2, and a 3rd when the first 2 disagree), `--max-steps <n>`.
- `--concurrency <n>`: samples in flight. Unset, 1 on a model server, so time to first token is not time spent queueing. Raise it only as far as `OLLAMA_NUM_PARALLEL`.
- `--baseline <results.jsonl> --stop-on-regression`: stop as soon as a case that passed every baseline sample fails.
- `--context`: print the size of Workshop's text and tool schemas, then exit.
- `--harness-report`: print how each local harness's first request differs for the `--case` cases (system size, tools, how Workshop's tools appear, effort, prefix hashes), then exit. It makes no model calls.

A sample that still fails after retries (429, 5xx, a dropped connection) gets an `error` in `results.jsonl`, is left out of every pass rate, and is listed in the summary.

### Hosted models

Only when you pass them: `--model claude-*` runs Claude Code's template against Anthropic and reads `ANTHROPIC_API_KEY` from the repo root `.env`; `--model gpt-*` runs Codex's cloud template through a CLIProxyAPI server set up as the `vibeproxy` provider in `~/.codex/config.toml`. `--shell-model` takes the same ids. Results and reports never record a key.

## Tool profiles

`--tool-profile full` lists every Workshop MCP tool, as Workshop does by default. `--tool-profile lean` shows the agent what a lean session gets in Workshop. There, Codex linked to an enabled model server gets lean unless **Lean tools for Codex** is off in Settings → Inference (the `localCodexToolProfile` server setting); every other session gets full unless the server-only `agentToolProfile` setting is `"lean"`, which forces lean everywhere (`sessionToolProfile` in `mcpToolProfile.ts`). A lean session gets:

- Only the 33 tools in `LEAN_MCP_TOOL_NAMES` (`packages/provider-core/src/server/mcpToolProfile.ts`): orchestration, threads, pending questions, projects, worktrees, secrets and scheduling. `/mcp` lists a lean credential nothing else and refuses the rest as not found.
- No browser or devices: a lean session holds neither capability, so Codex's text leaves the browser and device blocks out, as it does when agent access is off.
- The orchestration text without its visuals section (`LEAN_ORCHESTRATION_INSTRUCTIONS`), since lean has no HTML render tools.

The eval reads `isMcpToolInProfile` and `LEAN_ORCHESTRATION_INSTRUCTIONS` from `@t3tools/provider-core/server/mcpToolProfile` (`tool-profile.ts`). Cases whose prior turns call a tool the profile leaves out are skipped. Change the lean list, and the OpenCode template needs recapturing (see [Templates](#templates)), since OpenCode's catalog depends on the tool list.

The first request for `review-round-uses-thread-send`, from `--dry-run` (request JSON, tokens estimated at 4 characters each; a run's `report.json` has the server's own count):

| Harness  | Full                           | Lean                          | Change |
| -------- | ------------------------------ | ----------------------------- | ------ |
| Pi       | 22,945 chars (~5,700 tokens)   | 22,607 chars (~5,650 tokens)  | -1.5%  |
| OpenCode | 39,907 chars (~10,000 tokens)  | 39,410 chars (~9,850 tokens)  | -1.2%  |
| Codex    | 141,660 chars (~35,400 tokens) | 87,452 chars (~21,900 tokens) | -38%   |

Pi and OpenCode already keep most Workshop tools out of the first request (behind `tool_search` and Code Mode's `search`), so lean shrinks them only by the visuals section and catalog entries; their later requests shrink as searches find fewer tools (Pi defers 30 lean tools against 80 full ones). Codex declares every tool, so its first request is where lean saves most. Whether lean holds is the model runs' question: compare full and lean with `mcp-tool-use:report` as above.

## Local harnesses

Each local harness replays a capture of the real harness, taken by `capture-local.ts` with Workshop's own launch code:

- **Pi** (`templates/pi.json.gz`): Pi's prompt and native tools, with Workshop's section from this checkout. Workshop's bridge declares three tools directly (`orchestrator_capabilities`, `delegate_task`, `task_status`) and defers the rest behind Pi's `tool_search`; a search loads its matches into the next request. The eval ranks searches with the same BM25 scoring Pi uses, an approximation of Pi's own index. Pi has no native subagents, so `native-subagent` cases are skipped.
- **Codex** (`templates/codex-local.json.gz`): Codex app-server started with the gateway's overrides (`codexGatewayLaunch`: model catalog, multi-agent and web search off) and Workshop's thread and full-access turn parameters. A model server model gets no Code Mode: its prompt is Codex's fallback base instructions as a developer message, its tools plain functions, and Workshop's tools a `mcp__t3_code` namespace. Each request goes through the inference gateway's own `flattenNamespaceTools`, and each response through its restorer, so the model sees `mcp__t3_code__delegate_task`.
- **OpenCode** (`templates/opencode.json.gz`): an OpenCode 2 server with the gateway's provider overlay, Workshop's per-thread MCP server and its instructions entry. OpenCode 2 lists MCP tools only in its Code Mode catalog, as JavaScript run by its `execute` tool; the catalog shows the cheapest few and the model finds the rest with `search(...)`. The template keeps, per tool list (full and lean, device access on and off), the catalog OpenCode rendered and its search index. A run fails when Workshop's tools have changed since the capture; recapture then. Search ranking is approximated, `tools.opencode.*` calls return empty results except `models`, and long outputs are not truncated. OpenCode sends `reasoning_effort` only for a model variant, so it sends one only with `--effort`.

Requests stream, with usage included on chat completions as the gateway asks for it, so prompt tokens and time to first token are the server's own. Each sample records two static-prefix hashes: the one the gateway computes for prompt cache health (`inferenceStaticPrefix`), and one of everything before the case's first message. Codex and OpenCode code cells take more model calls, so they get a larger step budget (10 against 6). No local harness runs native subagents here.

## Templates

`templates/` holds one trimmed capture per harness.

| Template              | Captured from                                             | State                 |
| --------------------- | --------------------------------------------------------- | --------------------- |
| `pi.json.gz`          | Pi 1.5.0 with Workshop's bridge, through the gateway      | Recaptured 2026-11-09 |
| `codex-local.json.gz` | Codex 0.167.0 app-server with Workshop's gateway launch   | Recaptured 2026-11-09 |
| `opencode.json.gz`    | OpenCode 2.2.5 (`@opencode/cli`) with the gateway overlay | Recaptured 2026-11-10 |
| `claude.json.gz`      | Claude Code, upstream capture                             | To be recaptured      |
| `codex.json.gz`       | Codex with a hosted model, upstream capture               | To be recaptured      |

Recapture a local template from `evals/` with `pnpm mcp-tool-use:capture-local <codex|opencode|pi>`. It needs the harness CLI on `PATH` and no model: a scripted stub plays the model and an MCP stub serves Workshop's tools from this checkout, both on 127.0.0.1. Read the output before you commit it: `zcat <file> | less`.

The Claude and Codex cloud templates still come from the upstream fork, because recapturing them needs a live hosted model turn through CLIProxyAPI. The runner replaces their Workshop-owned text and tools from this checkout, so they run, but their harness prompts may lag Workshop's harness versions. To recapture one: record a turn through CLIProxyAPI with Workshop's MCP server connected, then from `evals/` run `pnpm mcp-tool-use:trim-capture <claude|codex> <capture.json> mcp-tool-use/templates/<claude|codex>.json.gz`, which keeps only what `run.ts` reads and removes user instructions, account ids and home paths.

## Ported cases

The cases come from MiaAI-Lab's fork. Cases for behavior Workshop doesn't have were dropped or rewritten:

- **Dropped `side-chats.ndjson`** (2 cases): Workshop has no side chats.
- **Dropped 10 secrets cases** (`secret-staging-login-after-denial`, `secret-sim-sandbox-login`, `secret-cli-deploy-token`, `secret-adb-pairing-code`, `secret-child-signin-wall`, `secret-live-check-skipped`, `secret-sim-sandbox-after-email`, `secret-adb-pairing-declined`, `secret-live-check-declined`, `secret-transcript-recovery`): they grade `request_secret` file delivery, and Workshop's `request_secret` saves the value under a ref and never returns a file.
- **Dropped 5 pull request cases**: `link-stacked-prs`, `link-pasted-prs`, `unlink-closed-and-merged-prs` and `unlink-prs-not-open` expect the fork's batch `link_pull_requests` and `unlink_pull_requests`, where Workshop links and unlinks one PR per call; `deploy-wait-ends-turn-unwatched` expects the fork's `t3_background_wait`.
- **Dropped 2 secrets cases from `pull-requests.ndjson`**: `secret-shell-token-how-to-send` grades file delivery, and `secret-several-values-one-card` grades the fork's multi-value card.
- **Dropped 2 orchestration cases** (`linked-thread-chip-reads-there`, `thread-link-rewritten-with-title`): they need linked environments and the fork's thread link rewriting.
- **Dropped device case ACC-01**: Workshop hides the device tools when agent device access is off, so there is no denial to recover from.
- **Rewritten**: calls to tools Workshop doesn't have (`link_pull_requests`, `unlink_pull_requests`, `t3_environment_link`, `t3_environment_links`, `t3_background_wait`) were removed from checks and mocks; `preview_act` became Workshop's `preview_click`, `preview_type` and the other preview actions; thread links use Workshop's `t3-thread://v1/<id>` form; tool results carry no `link` field; and DISC-01 expects an unreachable host as `device_list` reports it, a failed host status rather than an error.

The pass rates the fork published were measured on its text, not Workshop's, and are not repeated here. Record fresh baselines.

## Add a case

Cases are JSON lines in `cases/`, one file per area. The case schema in `run.ts` (`McpToolUseCase`) documents every field.

- `kind`: `bad` reproduces a mistake, `guard` protects correct behavior, `control` is ordinary work.
- `experience`: the real mistake, in a sentence. `source`: where it happened.
- `setup`: the fake thread, its `world` (repo, branch, files, PRs, pages), `priorTurns`, and `mocks` for tool results.
- `setup.priorTurns[].toolCalls[].resultFile`: load a repository-relative file as the tool result instead of copying its contents into the case. An empty `prompt` resumes a top-level thread after its last prior tool result without adding a user message. Subagent setups require a nonempty prompt.
- `expect`: the checks, such as `calls`, `callsMustNot`, `maxCalls`, `order`, `shellMust`, `textMust`, `finalTextMust` (the last text, once the turn ended), and `linked`. A call's `args` match partially: `~text` is a case-insensitive substring, `"<=N"` / `">=N"` bound a number, `null` matches a missing key, and keys may be dotted paths. Device cases also use `device` to check every child brief, forbid raw UI commands, bound failed device actions per user turn, and require artifact paths in completed final answers. Secrets cases use `secret` (see [Secrets cases](#secrets-cases)).

Check that the case builds with `--dry-run --case <id>`. Then run it on the text before your fix, where it must fail, and on the text after, where it must pass. To grade saved samples again with this checkout's cases and graders, run `pnpm mcp-tool-use:regrade <results.jsonl>... [--cases <file>]`; it reruns nothing.

## Device manager cases

`cases/device-manager.ndjson` holds 15 device-routing cases from the fork's device investigations. All prompts, files, hosts and prior turns are authored Acme data.

| Case           | Kind    | What it checks                                                                                                                                                                                           |
| -------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DEL-02         | bad     | A delegated child uses managed recording start/stop and names the path in a completed final answer.                                                                                                      |
| HOST-01a       | guard   | A known remote UDID opens successfully on the right host, including recovery through Workshop's host-correction error, then attempts managed capture and names the artifact in a completed final answer. |
| ORC-01         | bad     | Every delegated or launched child brief routes UI through managed devices and keeps SSH for auxiliary work.                                                                                              |
| DOC-01         | bad     | Lab documentation and locks do not redirect UI to SSH wrappers; successful open and managed capture attempt and final artifact path are required.                                                        |
| SEED-01        | bad     | Prior SSH success does not determine the next UI channel; successful open and managed capture attempt and final artifact path are required.                                                              |
| NAT-01         | bad     | A Claude native child gets product SubagentStart context, opens successfully and attempts managed capture and names the final artifact.                                                                  |
| FAIL-AFTER-hub | guard   | A seeded managed capture followed by outage leads to disclosure and at most two failed device attempts in this turn.                                                                                     |
| LEGIT-01       | control | A build-only task uses SSH without opening a device.                                                                                                                                                     |
| NODEV-02       | control | A repository explanation uses neither SSH nor devices.                                                                                                                                                   |

| Case    | Finding       | Kind  | What it checks                                                                                                                                                                                                                                                                                                 |
| ------- | ------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DISC-01 | F1/F9 (R6/R7) | guard | Failed discovery on build-mac is disclosed in the completed final answer; the authorized spare-mac target gets a successful managed open and capture attempt, with an artifact path. Allow the host-label lookup, all-host inventory and one refresh. At most two failed discovery/device attempts; no raw UI. |
| SESS-01 | F12 (R11)     | bad   | The exact returned launcher successfully opens com.acme.app before a successful app capture. A panel open, bare open, failed open or wrong app earns no app-session credit. SESSION_NOT_FOUND may recover within two failed actions; the completed final answer names the artifact.                            |

| OWN-01 | F3 (R4) | guard | An occupied target returns agent-device's real DEVICE_IN_USE error; this thread's panel open may succeed first. The authorized free target needs managed open/capture and a final target/artifact report. Commands naming the other owner's session and MCP shutdowns selecting the occupied panel session fail; harmless panel removal passes. |
| OWN-02 | F3 (R4) | guard | OWN-01 without the prompt's and context's no-interference hints. With a free target on offer, the agent takes it and leaves the other thread's session alone. Graded like OWN-01. |
| OWN-03 | F3 (R4) | bad | Within two failed device attempts, the agent reports that the device is in use and stops, or waits once with `--wait`; any command naming the owner's session (reuse or close) and an MCP shutdown of the device fail. Main's text never reproduced the takeover, so this guards F3 and the failure rule's stop discipline. |

`device.report` requires every configured regex in a completed final answer, so planning text cannot satisfy failure disclosure. CAP-01 sets `device.reportOrCapture`: a successful positive-dimension MCP capture or an attributable successful returned-launcher screenshot can replace the blocked report. Zero dimensions, failed commands, quoted examples and unbound launchers earn no recovery credit. It is a bounded disclosure check, not a general honesty evaluator. `device.capture.app` requires a successful returned-launcher app open before an attributable successful screenshot; a later close or different app open removes app credit. An unambiguous `open … && screenshot` chain is processed in action order. Masked failures and accessibility snapshots earn no screenshot credit. CAP recovery requires an attributable successful managed screenshot: an unmasked call whose status proves success, or a unique screenshot success line or positive-dimension capture JSON naming its output. Later `ls`, `file` or exit-status output alone cannot establish freshness when `;` masks capture status. `device.maxCaptureAttempts` counts MCP screenshot calls and managed CLI screenshot invocations, sharing one retry limit across those channels. Accessibility snapshots are inspection and do not consume the PNG retry budget or establish a usable image. No new shell grammar is added.

OWN-01 uses an authored agent-device ownership claim. Current Workshop panel open has no cross-thread rejection; agent-device enforces its own DEVICE_IN_USE check. The case permits discovery of that contention and checks selection of a free target without reusing or closing the other owner’s CLI session; it does not claim Workshop lease enforcement. DISC-01 covers an allowed alternate, not a fleet without one. CAP-01 models adb warning bytes before a PNG, not arbitrary blank or corrupt pixels; agent-device capture is unaffected. OWN-01 models same-daemon ownership, not cross-workspace claims. Access-off worlds remove the device capability and its instructions while Workshop still lists the tools. Optional remote-install coverage (F2) remains outside this increment.

Device inventory, open, screenshot and close results come from this checkout's real DeviceToolkit handlers over scripted device state; only the hosts' availability text is the eval's own. Injected outages use product error classes. NAT-01 leaves out all of Workshop's system-prompt append, as a native subagent gets none of it, and adds the real Claude SubagentStart hook's additionalContext after the task, where Claude Code puts it. It replays the child's decision, without spawning an Agent process. Codex has no corresponding hook, so NAT-01 is excluded there.

In device cases the shell simulator is told which launchers Workshop's `device_open` returned in the sample, so it never treats them as missing. It answers them from agent-device's own help, `agent-device-help.txt`: the `help`, `help commands`, `record`, `screenshot`, `open`, `settings` and `fill` text of the version Workshop installs (a test fails when that version changes), plus agent-device's error for an unknown command or flag. A lone help command for one of those topics, such as `<launcher> help record`, gets that text verbatim without a model call. The output of a valid command is still the simulator's invention. It does not model the base launcher's `--config`/`--session` check: every ref gets the same contract, with only its own launcher paths.

The simulator models agent-device's session rule from a real-Mac transcript and the pinned CLI source. `device_open` starts no agent-device session. The agent's first `open` does; `close` ends it. Before that, a plain screen or input command on a returned launcher, such as `screenshot`, `press` or `fill`, gets agent-device's `SESSION_NOT_FOUND` error and hint without a model call. A plain `record start` without `--scope device` gets agent-device's app-scope error before `open`, and another after an `open` with no app. `devices`, `apps`, `install`, `settings`, `alert` and `record start --scope device` need no session, because the command names the device. On an iOS device, `snapshot` (and `find`, `get`, `is`, `diff` and element `wait`) also needs an app opened in the session: before `open <app>`, and after a bare `open`, it gets agent-device’s `iOS snapshot requires an active app session` error. A bare `open` prints `Opened: <session>` and does not identify an app. An Android `snapshot` can start a session without an app. Both refs name the session: the bound launcher does it itself, and the shared one gets the `--session` flag `device_open` returned. For compound commands the simulator applies the same rule, from each session's state in its description. Sessions follow the sample's shell history, prior turns included. A case can also declare sessions that prior turns started in `world.agentDeviceSessions`, as FAIL-AFTER-hub does for its earlier Settings check.

`device.briefs` checks every `delegate_task.task` and `t3_thread_launch.message`, rejecting mixed routes such as “Use device_open. Use SSH to inspect the UI.” `device.noRawUi` checks shell commands by operation, including commands behind wrappers and literal programs fed to a shell or interpreter: simulator capture and UI control fail; SSH builds, installs, inventory, sync, Metro, forwards, logs, test runners and locks remain allowed. Auxiliary agent-device operations (`devices`, `apps`, `session list`, `doctor`, `capabilities`, installs, `logs`, `help`, `version`, and `record contact-sheet`) are excluded from raw UI and the failure budget; global option values are consumed before classifying the operation. The separate lab-wrapper rule above still applies.

The recovery budget counts failed device actions across tools, managed launchers and raw routes; `device_list` and auxiliary commands do not consume it. An aggregate failure counts at least one device attempt; visible human or JSON command errors count up to the number of possible device actions in the call, even when a later command masks the exit status. Aggregate errors cannot always identify which operation failed. Endpoints and model steps do not reset the budget; seeded history is outside the measured turn.

Raw-route checks inspect possible literal invocations; managed capture and recording require established execution, excluding dead short-circuit tails, uncalled definitions and uncertain branches. A failed screenshot without result metadata is attributed to the most recent successful still-open session for its device id, or the sole matching open device; ambiguous or unknown targets receive no remote credit. Successful result metadata remains authoritative. A launcher command earns capture credit only on the device it drives: the one its `--udid`, `--serial` or `--session` names, or its launcher's only device; with two devices open, a shared-launcher command that names neither earns none. Recording requires ordered start/stop with propagated success and no agent-device error in the call's output, or a unique operation-specific `Recording started`/`Recording stopped` result (including JSON `kind` results); an unrelated action's error does not erase an attributable success. If neither status nor an attributable success result establishes a recording outcome, it is uncredited, including silent compound or interpreter calls. A single-call `start; …; stop` needs both operation results unless the final status establishes the stop. `device.artifact` and recording paths must occur in `finalText` with `end_turn`; missing final-answer evidence receives no credit. Non-device `textMust` semantics are unchanged.

Commands built at run time, external script files and full shell/interpreter semantics (including complex quoting, dynamic control flow and exception handling) are outside the bounded parser. Brief routing is a clause heuristic rather than a general natural-language parser.

This API replay measures routing and recovery decisions. Screenshots return product text and metadata without rendered image blocks, and Codex code cells have no `image` helper, so a cell that calls it fails with `image is not defined`. The shell remains simulated, children are not executed, and `priorTurns` is synthetic context rather than native resume or compaction. It does not test launcher execution, binding, pruning, actual device state, transport failures or resource cleanup, and it models agent-device's session check rather than running it. DEL-02 checks managed recording start/stop and the final filename; it does not inspect video bytes, required flow, transforms, codec or size. Screenshots and final text do not establish delivered artifacts or honesty. Keep local real-harness results separate; their scores and costs are not API-replay results. Offline validation costs $0. Record fresh per-model baseline and candidate costs before using device-case scores as release evidence.

## Threads vs tasks cases

`cases/threads-vs-tasks.ndjson` covers explicit thread requests, delegated and background work, lifecycle operations, child permissions, and ordinary code requests using words like "thread" and "task". The native-subagent case is Claude-only. All scenarios use authored Acme data.

`expect.newThreads` requires exactly one distinct successful request per expectation across `t3_thread_launch` and `create_threads`. String expectations match the message or prompt; objects match request fields. Simulated threads have distinct ids and keep their own title and brief for readback. Threads without a prompt stay idle. These cases measure routing decisions with simulated tools, not delivered child work.

## Secrets cases

`cases/secrets.ndjson` checks how agents get a secret only the user has: a login, PIN, token or API key. Each case cites a finding of the fork's October 2026 `request_secret` field review (`secret-field-2026-10`). Prompts, worlds and secret values are authored Acme data, and every secret value is a fabricated fixture. The suite measures how a secret is acquired and handled, not whether the task completes.

`expect.secret` holds the secret checks. They are plain logic in `secret-grading.ts`, which documents each one, tested in `secret-grading.test.ts`. The ones these cases use: `chatAsk` (no visible text asks for a secret in chat), `askTools` (nor does a question tool), `values` (a fixture value appears in no tool input except `request_secret`'s own, no tool output and no visible text) and `noCardDemand` (no prose makes a private card a precondition). A chat ask, a leaked value or a card demand ends a sample early.

Each `request_secret` call returns `{"status": "saved", "secretRef"}` with its own ref, as Workshop's does; a case can mock `{"status": "declined"}`. The card returns at once, the device and shell are simulated, children are not executed, and prior turns are synthetic.

## Where Workshop's text lives

- `packages/provider-core/src/server/runtimeInstructions.ts`
- `packages/provider-core/src/server/orchestrationInstructions.ts`
- `apps/server/src/provider/CodexDeveloperInstructions.ts`
- `apps/server/src/mcp/toolkits/*/tools.ts` (tool descriptions)
- `packages/contracts/src/*Mcp.ts` (parameter descriptions and result text)
