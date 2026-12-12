import type { EnvironmentId, InferenceServerConfig, InferenceServerId } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { SearchIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { inferenceServerDisplayName } from "./InferenceSettings.logic";
import {
  inferenceServerMoveDropsKey,
  knownServerModelIds,
  repairCandidates,
  type RepairCandidate,
} from "./localModelSetup.logic";

type Search =
  | { readonly status: "searching" }
  | {
      readonly status: "done";
      readonly back: boolean;
      readonly candidates: ReadonlyArray<RepairCandidate>;
    }
  | { readonly status: "failed"; readonly message: string };

/**
 * Looks on a server's own computer for where it went, such as another port after a restart, and
 * moves its address there. A move that would delete the saved key, or a server that asks for a
 * key, goes through Change address so the key can be typed again.
 */
export function FindInferenceServerDialog({
  environmentId,
  computerLabel,
  id,
  config,
  lastModelIds,
  onBack,
  onChangeAddress,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly computerLabel: string;
  readonly id: InferenceServerId;
  readonly config: InferenceServerConfig;
  /** Models its last check listed. */
  readonly lastModelIds: ReadonlyArray<string>;
  /** It answers at its saved address again, so its status is worth checking now. */
  readonly onBack: () => void;
  /** Opens the edit dialog, with this address in place of the saved one when given. */
  readonly onChangeAddress: (baseUrl?: string) => void;
  readonly onClose: () => void;
}) {
  const name = inferenceServerDisplayName(id, config);
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const discover = useAtomCommand(serverEnvironment.discoverInferenceServers, {
    reportFailure: false,
  });
  const [search, setSearch] = useState<Search>({ status: "searching" });
  const [chosen, setChosen] = useState<string | null>(null);

  const knownIds = new Set([
    ...knownServerModelIds(id, [
      settings.defaultModelSelection,
      settings.textGenerationModelSelection,
      settings.sourceControlWriterModelSelection,
      settings.reviewGuideModelSelection,
    ]),
    ...lastModelIds,
  ]);
  const look = async () => {
    const result = await discover({ environmentId, input: {} });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      return {
        status: "failed",
        message: error instanceof Error ? error.message : "The search failed.",
      } as const;
    }
    return { status: "done", ...repairCandidates(result.value.servers, id, knownIds) } as const;
  };
  const settle = (next: Search) => {
    setSearch(next);
    if (next.status === "done" && next.back) onBack();
  };
  const searchOnOpen = useEffectEvent(() => look());
  const settleOnOpen = useEffectEvent(settle);
  // Searches once when the dialog opens; "Look again" searches on request.
  useEffect(() => {
    let active = true;
    void searchOnOpen().then((next) => {
      if (active) settleOnOpen(next);
    });
    return () => {
      active = false;
    };
  }, []);

  const candidates = search.status === "done" ? search.candidates : [];
  const selected =
    candidates.find((candidate) => candidate.server.baseUrl === chosen) ?? candidates[0];
  const needsKeyTyped =
    selected !== undefined &&
    (inferenceServerMoveDropsKey(config, selected.server.baseUrl) ||
      (selected.server.needsKey === true && config.apiKey === ""));

  const moveTo = (baseUrl: string) => {
    updateSettings({ inferenceServers: { [id]: { ...config, baseUrl } } });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Find {name}</DialogTitle>
          <DialogDescription>
            {name} stopped answering at {config.baseUrl}. This looks for model servers on{" "}
            {computerLabel} in case it restarted at another address.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            {search.status === "searching" ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner size="md" />
                Looking for model servers on {computerLabel}…
              </p>
            ) : search.status === "failed" ? (
              <p className="text-sm text-destructive">{search.message}</p>
            ) : search.back ? (
              <p className="text-sm">
                {name} answers at {config.baseUrl} again, so its address needs no change.
              </p>
            ) : candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No other model server answers on {computerLabel}. Start {name} again and look again,
                or change its address by hand.
              </p>
            ) : (
              <>
                <RadioGroup
                  aria-label={`Where ${name} may be now`}
                  value={selected?.server.baseUrl ?? ""}
                  onValueChange={(value) => setChosen(String(value))}
                >
                  {candidates.map((candidate) => (
                    <RepairCandidateOption key={candidate.server.baseUrl} candidate={candidate} />
                  ))}
                </RadioGroup>
                {needsKeyTyped ? (
                  <Alert variant="warning">
                    <AlertDescription>
                      {config.apiKey === ""
                        ? "This server asks for an API key, so Change address opens with this address for you to add one."
                        : `${name} has a saved API key, and a key stays only with its host and port. Moving it deletes the key, so Change address opens with this address for you to type the key again.`}
                    </AlertDescription>
                  </Alert>
                ) : null}
              </>
            )}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="ghost"
            className="sm:mr-auto"
            disabled={search.status === "searching"}
            onClick={() => {
              setSearch({ status: "searching" });
              void look().then(settle);
            }}
          >
            <SearchIcon className="size-3.5" aria-hidden />
            Look again
          </Button>
          {search.status === "done" && search.back ? (
            <Button onClick={onClose}>Done</Button>
          ) : selected === undefined ? (
            <Button
              variant="outline"
              disabled={search.status === "searching"}
              onClick={() => onChangeAddress()}
            >
              Change address
            </Button>
          ) : needsKeyTyped ? (
            <Button onClick={() => onChangeAddress(selected.server.baseUrl)}>Change address</Button>
          ) : (
            <Button onClick={() => moveTo(selected.server.baseUrl)}>Use this address</Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RepairCandidateOption({ candidate }: { readonly candidate: RepairCandidate }) {
  const { server } = candidate;
  const models = server.models.map((model) => model.id);
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-input bg-muted/25 px-3 py-2.5">
      <Radio className="mt-0.5" value={server.baseUrl} />
      <span className="grid min-w-0 gap-0.5 text-xs">
        <span className="flex flex-wrap items-center gap-1.5">
          {server.engine ? <span className="font-medium">{server.engine}</span> : null}
          <span className="font-mono text-muted-foreground">{server.baseUrl}</span>
          {candidate.sameModel ? (
            <Badge variant="success" size="sm">
              Serves its model
            </Badge>
          ) : null}
        </span>
        <span className="wrap-anywhere text-muted-foreground">
          {server.needsKey === true
            ? "Lists its models only with an API key."
            : describeModels(models)}
        </span>
      </span>
    </label>
  );
}

function describeModels(models: ReadonlyArray<string>): string {
  const shown = models.slice(0, 3).join(", ");
  return models.length > 3 ? `${shown} and ${models.length - 3} more` : shown;
}
