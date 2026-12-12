import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DEFAULT_MORNING_BRIEF_POLICY,
  type EnvironmentId,
  type MorningBriefSchedulePolicyPatch,
  type MorningBriefStateResponse,
} from "@t3tools/contracts";
import { mergeMorningBriefPolicyPatch } from "@t3tools/client-runtime/task-routing";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import { enforceLocalOnlyBriefPolicyPatch } from "./morningBriefPresentation";

export { enforceLocalOnlyBriefPolicyPatch };

const INITIAL_MORNING_BRIEF_STATE: MorningBriefStateResponse = {
  policy: DEFAULT_MORNING_BRIEF_POLICY,
  latest: null,
};

const morningBriefCacheByEnvironment = new Map<EnvironmentId, MorningBriefStateResponse>();

export function clearMorningBriefCacheForTests(): void {
  morningBriefCacheByEnvironment.clear();
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

export interface MorningBriefController {
  readonly environmentId: EnvironmentId | null;
  readonly connected: boolean;
  readonly canRead: boolean;
  readonly canOperate: boolean;
  readonly state: MorningBriefStateResponse;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly generating: boolean;
  readonly errorMessage: string | null;
  readonly refresh: () => Promise<boolean>;
  readonly generateNow: (force?: boolean) => Promise<boolean>;
  readonly updatePolicy: (patch: MorningBriefSchedulePolicyPatch) => Promise<boolean>;
  readonly dismiss: (briefId?: string) => Promise<boolean>;
}

export function useMorningBriefController(
  environmentId: EnvironmentId | null,
  options?: { readonly autoFetch?: boolean },
): MorningBriefController {
  const autoFetch = options?.autoFetch !== false;
  const [state, setState] = useState<MorningBriefStateResponse>(
    () =>
      (environmentId ? morningBriefCacheByEnvironment.get(environmentId) : undefined) ??
      INITIAL_MORNING_BRIEF_STATE,
  );
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const trackedEnvironmentId = useRef<EnvironmentId | null>(environmentId);

  useEffect(() => {
    if (trackedEnvironmentId.current === environmentId) return;
    trackedEnvironmentId.current = environmentId;
    setState(
      (environmentId ? morningBriefCacheByEnvironment.get(environmentId) : undefined) ??
        INITIAL_MORNING_BRIEF_STATE,
    );
    setErrorMsg(null);
  }, [environmentId]);

  const { connectedEnvironments } = useRemoteConnectionStatus();
  const hasReadScope = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const hasOperateScope = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const connected =
    environmentId !== null &&
    connectedEnvironments.some(
      (entry) => entry.environmentId === environmentId && entry.connectionState === "connected",
    );
  const canRead = connected && hasReadScope;
  const canOperate = connected && hasOperateScope;

  const getLatestCmd = useAtomCommand(serverEnvironment.getMorningBriefLatest, {
    reportFailure: false,
  });
  const generateNowCmd = useAtomCommand(serverEnvironment.generateMorningBriefNow, {
    reportFailure: false,
  });
  const updatePolicyCmd = useAtomCommand(serverEnvironment.updateMorningBriefPolicy, {
    reportFailure: false,
  });
  const dismissCmd = useAtomCommand(serverEnvironment.dismissMorningBrief, {
    reportFailure: false,
  });

  const commitState = useCallback(
    (next: MorningBriefStateResponse) => {
      setState(next);
      if (environmentId) {
        morningBriefCacheByEnvironment.set(environmentId, next);
      }
    },
    [environmentId],
  );

  const refresh = useCallback(async () => {
    if (!environmentId || !canRead) return false;
    setLoading(true);
    setErrorMsg(null);
    try {
      const result = await getLatestCmd({ environmentId, input: {} });
      if (AsyncResult.isFailure(result)) {
        setErrorMsg(
          errorMessage(squashAtomCommandFailure(result), "Unable to load Morning Desk Brief."),
        );
        return false;
      }
      commitState(result.value);
      return true;
    } finally {
      setLoading(false);
    }
  }, [canRead, commitState, environmentId, getLatestCmd]);

  useEffect(() => {
    if (!autoFetch || !environmentId || !canRead) return;
    void refresh();
  }, [autoFetch, canRead, environmentId, refresh]);

  const generateNow = useCallback(
    async (force = true) => {
      if (!environmentId || !canOperate) {
        setErrorMsg("Connect with operate permission to run a Morning Brief.");
        return false;
      }
      setGenerating(true);
      setBusy(true);
      setErrorMsg(null);
      try {
        const result = await generateNowCmd({ environmentId, input: { force } });
        if (AsyncResult.isFailure(result)) {
          setErrorMsg(
            errorMessage(squashAtomCommandFailure(result), "Morning Brief generation failed."),
          );
          return false;
        }
        commitState(result.value);
        return true;
      } finally {
        setGenerating(false);
        setBusy(false);
      }
    },
    [canOperate, commitState, environmentId, generateNowCmd],
  );

  const updatePolicy = useCallback(
    async (patch: MorningBriefSchedulePolicyPatch) => {
      if (!environmentId || !canOperate) {
        setErrorMsg("Connect with operate permission to update Morning Brief schedule.");
        return false;
      }
      const enforcedPatch = enforceLocalOnlyBriefPolicyPatch(patch);
      const previous = state;
      const optimistic: MorningBriefStateResponse = {
        ...previous,
        policy: mergeMorningBriefPolicyPatch(previous.policy, enforcedPatch),
      };
      commitState(optimistic);
      setBusy(true);
      setErrorMsg(null);
      try {
        const result = await updatePolicyCmd({ environmentId, input: enforcedPatch });
        if (AsyncResult.isFailure(result)) {
          commitState(previous);
          setErrorMsg(
            errorMessage(squashAtomCommandFailure(result), "Failed to update brief schedule."),
          );
          return false;
        }
        commitState(result.value);
        return true;
      } finally {
        setBusy(false);
      }
    },
    [canOperate, commitState, environmentId, state, updatePolicyCmd],
  );

  const dismiss = useCallback(
    async (briefId?: string) => {
      if (!environmentId || !canOperate) return false;
      setBusy(true);
      setErrorMsg(null);
      try {
        const result = await dismissCmd({
          environmentId,
          input: briefId !== undefined ? { briefId } : {},
        });
        if (AsyncResult.isFailure(result)) {
          setErrorMsg(errorMessage(squashAtomCommandFailure(result), "Failed to dismiss brief."));
          return false;
        }
        commitState(result.value);
        return true;
      } finally {
        setBusy(false);
      }
    },
    [canOperate, commitState, dismissCmd, environmentId],
  );

  return {
    environmentId,
    connected,
    canRead,
    canOperate,
    state,
    loading,
    busy,
    generating,
    errorMessage: errorMsg,
    refresh,
    generateNow,
    updatePolicy,
    dismiss,
  };
}
