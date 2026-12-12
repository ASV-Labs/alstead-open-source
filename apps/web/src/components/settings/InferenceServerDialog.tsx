import type { EnvironmentId, InferenceServerConfig, InferenceServerId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Result from "effect/Result";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  draftFromInferenceServer,
  EMPTY_INFERENCE_SERVER_DRAFT,
  inferenceServerDisplayName,
  inferenceServerFromDraft,
  inferenceServerDraftDropsSavedKey,
  type InferenceServerDraft,
  type InferenceServers,
} from "./InferenceSettings.logic";
import { SecretInput } from "./SecretInput";

function FieldError({
  id,
  message,
}: {
  readonly id: string;
  readonly message: string | undefined;
}) {
  return message === undefined ? null : (
    <p id={id} role="alert" className="text-xs text-destructive">
      {message}
    </p>
  );
}

function FieldHint({ id, children }: { readonly id: string; readonly children: string }) {
  return (
    <p id={id} className="text-xs text-muted-foreground">
      {children}
    </p>
  );
}

/**
 * Mounted per open, so each open starts from a fresh draft. The API key is write-only: a saved
 * key arrives redacted and is sent back unchanged unless the user types a new one or removes it.
 */
export function InferenceServerDialog({
  onClose,
  environmentId,
  environmentLabel,
  servers,
  existing,
  initialDraft,
  initialBaseUrl,
  note,
}: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly servers: InferenceServers;
  readonly existing?: { readonly id: InferenceServerId; readonly config: InferenceServerConfig };
  /** Prefills an added server, such as one copied from another computer. */
  readonly initialDraft?: InferenceServerDraft;
  /** Prefills a new address for the existing server, such as one found on its computer. */
  readonly initialBaseUrl?: string;
  readonly note?: string;
}) {
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  // An older server keeps no watchdog, so the switch would change nothing there.
  const hasWatchdog =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .inferenceWatchdog === true;
  const [draft, setDraft] = useState<InferenceServerDraft>(
    existing
      ? {
          ...draftFromInferenceServer(existing.config),
          ...(initialBaseUrl === undefined ? {} : { baseUrl: initialBaseUrl }),
        }
      : (initialDraft ?? EMPTY_INFERENCE_SERVER_DRAFT),
  );
  const [submitted, setSubmitted] = useState(false);
  const result = inferenceServerFromDraft(
    draft,
    new Set(Object.keys(servers)),
    existing ? { mode: "edit", ...existing } : { mode: "add" },
  );
  const issues = Result.isFailure(result) ? result.failure : {};
  const shown = submitted ? issues : {};
  const dropsSavedKey = inferenceServerDraftDropsSavedKey(draft, existing?.config.baseUrl);
  const keySaved = draft.savedApiKey !== "" && !draft.clearApiKey && !dropsSavedKey;
  const fallbackOptions = Object.entries(servers)
    .filter(([id]) => id !== existing?.id)
    .map(([id, config]) => ({
      id,
      label: `${inferenceServerDisplayName(id, config)}${config.enabled ? "" : " (off)"}`,
    }));
  if (draft.fallbackServerId !== "" && !(draft.fallbackServerId in servers)) {
    fallbackOptions.push({
      id: draft.fallbackServerId,
      label: `${draft.fallbackServerId} (not registered)`,
    });
  }

  const update = (patch: Partial<InferenceServerDraft>) => setDraft({ ...draft, ...patch });
  const save = () => {
    setSubmitted(true);
    if (Result.isFailure(result)) return;
    updateSettings({ inferenceServers: { [result.success.id]: result.success.config } });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {existing
              ? `Edit ${inferenceServerDisplayName(existing.id, existing.config)}`
              : "Add a model server"}
          </DialogTitle>
          <DialogDescription>
            An OpenAI-compatible model server that {environmentLabel} can reach. localhost means{" "}
            {environmentLabel} itself. The key stays on {environmentLabel}.
            {note ? ` ${note}` : null}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="inference-server-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="inference-server-url">Address</Label>
              <Input
                id="inference-server-url"
                placeholder="http://localhost:11434/v1"
                value={draft.baseUrl}
                onChange={(event) => update({ baseUrl: event.target.value })}
                spellCheck={false}
                aria-invalid={shown.baseUrl !== undefined}
                aria-describedby={
                  shown.baseUrl !== undefined ? "inference-server-url-error" : undefined
                }
                autoFocus
              />
              <FieldError id="inference-server-url-error" message={shown.baseUrl} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="inference-server-name">Name (optional)</Label>
              <Input
                id="inference-server-name"
                placeholder="Defaults to the host name"
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
                maxLength={64}
                aria-invalid={shown.name !== undefined}
                aria-describedby={
                  shown.name !== undefined ? "inference-server-name-error" : undefined
                }
              />
              <FieldError id="inference-server-name-error" message={shown.name} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="inference-server-key">API key (optional)</Label>
              <SecretInput
                id="inference-server-key"
                configured={keySaved}
                value={draft.apiKey}
                disabled={draft.clearApiKey}
                onChange={(event) => update({ apiKey: event.target.value })}
              />
              {draft.savedApiKey !== "" ? (
                <div className="flex items-center justify-between gap-2">
                  <FieldHint id="inference-server-key-hint">
                    {draft.clearApiKey
                      ? "The saved key is deleted when you save."
                      : dropsSavedKey
                        ? "This address is on another host or port, so the saved key is deleted when you save. Type the key again to keep using one."
                        : "A key is saved. Leave this empty to keep it."}
                  </FieldHint>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => update({ apiKey: "", clearApiKey: !draft.clearApiKey })}
                  >
                    {draft.clearApiKey ? "Keep key" : "Remove key"}
                  </Button>
                </div>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="inference-server-concurrency">
                Max concurrent requests (optional)
              </Label>
              <Input
                id="inference-server-concurrency"
                inputMode="numeric"
                placeholder="As the server reports, or 1"
                value={draft.maxConcurrency}
                onChange={(event) => update({ maxConcurrency: event.target.value })}
                aria-invalid={shown.maxConcurrency !== undefined}
                aria-describedby={
                  shown.maxConcurrency !== undefined
                    ? "inference-server-concurrency-error"
                    : "inference-server-concurrency-hint"
                }
              />
              <FieldHint id="inference-server-concurrency-hint">
                Linked providers' requests beyond this wait in a queue, chat first.
              </FieldHint>
              <FieldError id="inference-server-concurrency-error" message={shown.maxConcurrency} />
            </div>
            {fallbackOptions.length > 0 ? (
              <div className="grid gap-1.5">
                <Label htmlFor="inference-server-fallback">Fallback server (optional)</Label>
                <Select
                  value={draft.fallbackServerId}
                  onValueChange={(value) => {
                    if (typeof value === "string") update({ fallbackServerId: value });
                  }}
                >
                  <SelectTrigger
                    id="inference-server-fallback"
                    aria-invalid={shown.fallbackServerId !== undefined}
                    aria-describedby={
                      shown.fallbackServerId !== undefined
                        ? "inference-server-fallback-error"
                        : "inference-server-fallback-hint"
                    }
                  >
                    <SelectValue>
                      {fallbackOptions.find((option) => option.id === draft.fallbackServerId)
                        ?.label ?? "None"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    <SelectItem value="">None</SelectItem>
                    {fallbackOptions.map((option) => (
                      <SelectItem key={option.id} value={option.id}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <FieldHint id="inference-server-fallback-hint">
                  Takes linked providers' requests while this server is down, if it serves the same
                  model. A session that starts while this one is down uses it if it is ready.
                </FieldHint>
                <FieldError id="inference-server-fallback-error" message={shown.fallbackServerId} />
              </div>
            ) : null}
            {hasWatchdog ? (
              <div className="flex items-center justify-between gap-4">
                <div className="grid min-w-0 gap-1.5">
                  <Label htmlFor="inference-server-watchdog">Stop runaway replies</Label>
                  <FieldHint id="inference-server-watchdog-hint">
                    Ends a reply that repeats itself, reasons without answering or goes silent, so
                    it stops holding this server.
                  </FieldHint>
                </div>
                <Switch
                  id="inference-server-watchdog"
                  aria-describedby="inference-server-watchdog-hint"
                  checked={draft.watchdog}
                  onCheckedChange={(checked) => update({ watchdog: Boolean(checked) })}
                />
              </div>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="inference-server-form"
            disabled={submitted && Result.isFailure(result)}
          >
            {existing ? "Save changes" : "Add server"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
