import {
  AuthFilesystemWriteScope,
  MEMORY_HUB_WS_METHODS,
  type EnvironmentId,
} from "@alstead/contracts";
import { createEnvironmentRpcCommand } from "@alstead/client-runtime/state/runtime";
import { createRef, useEffect, useMemo, useRef } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  confirmProjectFileQueryData,
  getProjectFileContents,
  getUnsavedProjectFileQueryData,
} from "./projectFilesQueryState";

const FILE_SAVE_DEBOUNCE_MS = 500;

const recordEditSignalCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:record-edit-signal:file",
  tag: MEMORY_HUB_WS_METHODS.memoryHubRecordEditSignal,
});

interface FileSaveOptions {
  environmentId: EnvironmentId;
  cwd: string;
  relativePath: string;
  onPendingChange: (relativePath: string, pending: boolean) => void;
}

export function useFileSaveCoordinator({
  environmentId,
  cwd,
  relativePath,
  onPendingChange,
}: FileSaveOptions): Pick<FileSaveCoordinator, "change"> {
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const writeFile = useAtomCommand(projectEnvironment.writeFile);
  const baselineContentsRef = useRef<string | null>(null);
  useEffect(() => {
    const initial = getProjectFileContents(environmentId, cwd, relativePath);
    baselineContentsRef.current = initial ?? null;
  }, [cwd, environmentId, relativePath]);
  const session = useMemo(() => {
    const coordinatorRef = createRef<FileSaveCoordinator>();
    return {
      change: (contents: string) => {
        if (baselineContentsRef.current === null) {
          baselineContentsRef.current =
            getProjectFileContents(environmentId, cwd, relativePath) ?? contents;
        }
        return coordinatorRef.current?.change(contents);
      },
      setup: () => {
        const coordinator = new FileSaveCoordinator({
          debounceMs: FILE_SAVE_DEBOUNCE_MS,
          canPersist: () => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
          onPendingChange: (pending) => onPendingChange(relativePath, pending),
          persist: (nextContents) =>
            writeFile({
              environmentId,
              input: { cwd, relativePath, contents: nextContents },
            }),
          onConfirmed: (confirmedContents) => {
            const originalText = baselineContentsRef.current;
            baselineContentsRef.current = confirmedContents;
            confirmProjectFileQueryData(environmentId, cwd, relativePath, confirmedContents);
            if (originalText !== null && originalText !== confirmedContents) {
              void recordEditSignalCommand
                .run(appAtomRegistry, {
                  environmentId,
                  input: {
                    originalText,
                    editedText: confirmedContents,
                    filePath: relativePath,
                  },
                })
                .catch(() => undefined);
            }
          },
        });
        coordinatorRef.current = coordinator;
        return () => {
          coordinatorRef.current = null;
          coordinator.dispose();
        };
      },
    };
  }, [cwd, environmentId, onPendingChange, relativePath, writeFile]);

  // StrictMode replays effect setup. Retired file sessions stay inert, while the
  // replay gets a fresh coordinator instead of reusing a disposed one.
  useEffect(session.setup, [session]);
  useEffect(() => {
    if (!canWriteFiles) return;
    let cancelled = false;
    // Replay must retire the first session before recovery queues a draft to flush.
    queueMicrotask(() => {
      if (cancelled) return;
      const unsaved = getUnsavedProjectFileQueryData(environmentId, cwd, relativePath);
      if (unsaved) session.change(unsaved.contents);
    });
    return () => {
      cancelled = true;
    };
  }, [canWriteFiles, cwd, environmentId, relativePath, session]);
  return session;
}
