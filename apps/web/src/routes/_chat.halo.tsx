import { getEnvironmentSpeechModels } from "@alstead/client-runtime/voice-input";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";

import { HaloWorkspace, type HaloListeningModelSummary } from "../components/halo/HaloWorkspace";
import { usePrimarySettings } from "../hooks/useSettings";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { usePreparedConnection } from "../state/session";

function HaloRoutePage() {
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const environment = useEnvironment(environmentId);
  const providerSettings = usePrimarySettings();
  const serverProviders = environment?.serverConfig?.providers ?? [];
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const [listeningModel, setListeningModel] = useState<HaloListeningModelSummary | null>(null);

  useEffect(() => {
    if (!prepared) return;
    const abortController = new AbortController();
    void runEnvironmentSpeech(getEnvironmentSpeechModels(prepared), {
      signal: abortController.signal,
    })
      .then((catalog) => {
        if (abortController.signal.aborted) return;
        const active = catalog.models.find((m) => m.active) ?? catalog.models[0];
        if (active) {
          setListeningModel({
            name: active.name,
            installed: active.state === "installed",
          });
        }
      })
      .catch(() => undefined);
    return () => {
      abortController.abort();
    };
  }, [prepared]);

  return (
    <HaloWorkspace
      listeningModel={listeningModel}
      environmentId={environmentId}
      serverProviders={serverProviders}
      defaultModelSelection={providerSettings.defaultModelSelection}
      providerSettings={providerSettings}
      onOpenProviderSettings={(instanceId) => {
        if (environmentId) {
          void navigate({
            to: "/settings/providers",
            search: { environmentId, instanceId },
          });
        } else {
          void navigate({ to: "/settings/providers" });
        }
      }}
      onOpenVoiceSettings={() => void navigate({ to: "/settings/voice" })}
    />
  );
}

export const Route = createFileRoute("/_chat/halo")({
  component: HaloRoutePage,
});
