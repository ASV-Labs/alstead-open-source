/**
 * Thin CLI entry.
 *
 * Every ACP agent spawns `haven acp-mcp-bridge` while opening its session, and
 * terminal-fallback agents run `haven acp-mcp-call` per tool call, so their
 * startup sits on first-message latency. Both dispatch here before the full
 * CLI module graph (seconds of evaluation) loads; everything else defers to
 * the real CLI in ./binCli.ts.
 */
import { isEntrypoint } from "./entrypoint.ts";

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  const command = process.argv[2];
  if (command === "acp-mcp-bridge" || command === "acp-mcp-call") {
    const { runAcpMcpCliFastPath } = await import("./mcp/AcpMcpStdioBridge.ts");
    try {
      await runAcpMcpCliFastPath(command, process.argv.slice(3));
    } catch (error) {
      process.stderr.write(
        `${command}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    }
  } else if (command === "mcp-bridge" || command === "mcp-call") {
    const { runPublicMcpCliFastPath } = await import("./mcp/AcpMcpStdioBridge.ts");
    try {
      await runPublicMcpCliFastPath(command, process.argv.slice(3));
    } catch (error) {
      process.stderr.write(
        `${command}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    }
  } else if (command === "__speech-worker") {
    const mode = process.argv[3];
    if (mode !== "discover" && mode !== "model") throw new Error("Unknown speech worker mode.");
    const { runNativeSpeechWorker } = await import("./speech/native.ts");
    await runNativeSpeechWorker(mode, process.argv[4]);
  } else {
    const { runCli } = await import("./binCli.ts");
    runCli();
  }
}
