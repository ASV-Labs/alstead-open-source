# Evals

An eval runs a real model against Alstead Workshop's real text or code and scores what the model does. Use one where a unit test cannot help: model output changes from run to run, and a small copy change can move it.

Write or run an eval when a change affects what a model sees or does: agent instructions, MCP tool descriptions and schemas, tool results, or the tool profile a session gets.

| Eval                          | Measures                                                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| [mcp-tool-use](mcp-tool-use/) | Whether agents use Workshop's MCP tools correctly in fake threads, and what each harness and tool profile costs in a prompt. |

## Run an eval

1. Run `vp i` at the repo root.
2. Start a model server, such as Ollama. Evals target a local model server by default and call nothing else.
3. From `evals/`, run `pnpm <eval> --model <id> --out runs/<name>`. `runs/` is gitignored.

A hosted model (Anthropic, OpenAI, or a proxy in front of them) runs only when you name it with `--model` or `--shell-model`. Its key goes in the repo root `.env`, which is gitignored and loaded by the eval scripts. Never print or commit a key; results and reports never record one.

Each eval's README lists its flags and what a run writes. Start with one case and one sample to check the setup.

Evals call models, so CI does not run them. CI typechecks this package and runs the graders' unit tests, which need no network and no model.

## The shape of an eval

- `evals/<eval>/run.ts` is the entry point. `package.json` has a script with the eval's name.
- `evals/<eval>/README.md` says what the eval measures, how to run it, and how to add a case.
- Cases are data, in `cases/`. Each case has an `id`, says where it came from, and has its checks.
- The eval imports the code under test from source. Never copy prompts, tool descriptions, or schemas into an eval, so it always tests the current text.
- A run writes results rows to `--out`, plus a summary and a report for a person.
- `*.test.ts` tests the grader and the metrics, which are plain logic.

## Rules for cases

- A case reproduces a real bad experience, or guards a real good one. Name its source.
- Add the case before the fix. It must fail on the old text and pass on the new text.
- If you change a case, the changed case must still fail on the text it was written against. Prefer to fix Workshop over loosening a case.
- Add controls: cases where the correct action is ordinary work. They catch a fix that overcorrects.
- Model output varies. Run each case several times. A case fails when half or more of its samples fail. Compare against a baseline on the same model, not against an absolute score.
- No user data in cases, fixtures, or templates. Use `/home/user` and `acme/app`. Read every captured fixture before you commit it.

## Add an eval

1. Copy the shape above from `mcp-tool-use`.
2. Add a script to `package.json`, a README, and a row to the table above.
3. Move code a second eval needs (model clients, the shell simulator, sampling, summaries) to `evals/shared/` and use it from both. Do not build shared code before a second eval needs it.
