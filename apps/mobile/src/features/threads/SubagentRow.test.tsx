import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  ActivityIndicator: () => <span data-spinner="true" />,
  Pressable: ({
    children,
    accessibilityLabel,
    disabled,
  }: {
    children: ReactNode;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled}>
      {children}
    </button>
  ),
  View: "div",
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useProject: () => null,
  useThreadShell: () => null,
}));

import { SubagentRow, resolveSubagentStopInput } from "./SubagentRow";

const parentThreadId = ThreadId.make("thread-parent");
const childThreadId = ThreadId.make("thread-child");
const subagentId = NodeId.make("node-subagent");
const runId = RunId.make("run-1");
const startedAt = DateTime.makeUnsafe("2026-09-09T12:00:00.000Z");
const codexDriver = ProviderDriverKind.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");

describe("resolveSubagentStopInput", () => {
  it("targets childThreadId for active started app-owned subagents", () => {
    expect(
      resolveSubagentStopInput({
        id: subagentId,
        threadId: parentThreadId,
        childThreadId,
        origin: "app_owned",
        driver: codexDriver,
        runId,
        nativeTaskRef: null,
        status: "running",
        startedAt,
      }),
    ).toEqual({ threadId: childThreadId });
  });

  it("targets parent thread + subagentId for active claudeAgent provider-native subagents with strong refs", () => {
    expect(
      resolveSubagentStopInput({
        id: subagentId,
        threadId: parentThreadId,
        childThreadId: null,
        origin: "provider_native",
        driver: claudeDriver,
        runId,
        nativeTaskRef: {
          strength: "strong",
          nativeId: "native-1",
          provider: "claudeAgent",
        } as never,
        status: "waiting",
        startedAt,
      }),
    ).toEqual({ threadId: parentThreadId, subagentId });
  });

  it("returns null for settled, unstarted, or non-stoppable provider-native subagents", () => {
    expect(
      resolveSubagentStopInput({
        id: subagentId,
        threadId: parentThreadId,
        childThreadId,
        origin: "app_owned",
        driver: codexDriver,
        runId,
        nativeTaskRef: null,
        status: "completed",
        startedAt,
      }),
    ).toBeNull();

    expect(
      resolveSubagentStopInput({
        id: subagentId,
        threadId: parentThreadId,
        childThreadId,
        origin: "app_owned",
        driver: codexDriver,
        runId,
        nativeTaskRef: null,
        status: "running",
        startedAt: null,
      }),
    ).toBeNull();

    expect(
      resolveSubagentStopInput({
        id: subagentId,
        threadId: parentThreadId,
        childThreadId: null,
        origin: "provider_native",
        driver: codexDriver,
        runId,
        nativeTaskRef: { strength: "strong", nativeId: "native-1", provider: "codex" } as never,
        status: "running",
        startedAt,
      }),
    ).toBeNull();
  });
});

describe("SubagentRow stop button", () => {
  const subagent = {
    threadId: parentThreadId,
    childThreadId,
    model: "gpt-5",
    driver: codexDriver,
    providerInstanceId: ProviderInstanceId.make("codex"),
    title: "Code Reviewer",
    prompt: "Review the diff",
    status: "running" as const,
    progress: "Inspecting files",
    result: null,
  };

  it("renders a Stop button only when onStop is provided", () => {
    const withoutStop = renderToStaticMarkup(
      <SubagentRow
        environmentId={EnvironmentId.make("env-1")}
        subagent={subagent}
        elapsed={null}
      />,
    );
    expect(withoutStop).not.toContain("Stop");

    const withStop = renderToStaticMarkup(
      <SubagentRow
        environmentId={EnvironmentId.make("env-1")}
        subagent={subagent}
        elapsed={null}
        onStop={() => {}}
      />,
    );
    expect(withStop).toContain('aria-label="Stop Code Reviewer"');
    expect(withStop).toContain('data-symbol="stop.fill"');
    expect(withStop).toContain("Stop");
  });

  it("disables the Stop button and shows a spinner while stopping", () => {
    const stoppingMarkup = renderToStaticMarkup(
      <SubagentRow
        environmentId={EnvironmentId.make("env-1")}
        subagent={subagent}
        elapsed={null}
        onStop={() => {}}
        stopping
      />,
    );
    expect(stoppingMarkup).toContain("disabled");
    expect(stoppingMarkup).toContain('data-spinner="true"');
  });
});
