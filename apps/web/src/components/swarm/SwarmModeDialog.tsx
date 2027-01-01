import type {
  EnvironmentId,
  MemoryHubConsentDecision,
  MemoryOutboundConsentRequest,
  ProjectId,
  ProviderInstanceId,
  SavedSwarmPreset,
  SwarmAgentSlot,
  SwarmContextPolicy,
  SwarmPattern,
  SwarmRunInput,
  SwarmSavePresetInput,
} from "@alstead/contracts";
import {
  BookmarkPlusIcon,
  FolderOpenIcon,
  LockIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { OutboundMemoryConsentBanner } from "../memory/OutboundMemoryConsentBanner";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

export const OPEN_SWARM_MODE_EVENT = "alstead:open-swarm-mode";

export interface SwarmEnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface SwarmProviderOption {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
}

export interface SwarmModeDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly projectId?: ProjectId | null;
  readonly initialPrompt?: string;
  readonly initialPreset?: SavedSwarmPreset | null;
  readonly environments: ReadonlyArray<SwarmEnvironmentOption>;
  readonly providers: ReadonlyArray<SwarmProviderOption>;
  readonly savedPresets?: ReadonlyArray<SavedSwarmPreset>;
  readonly launching?: boolean;
  readonly error?: string | null;
  readonly pendingConsent?: MemoryOutboundConsentRequest | null;
  readonly resolvingConsent?: boolean;
  readonly consentError?: string | null;
  readonly onResolveConsent?: (decision: MemoryHubConsentDecision) => void | Promise<void>;
  readonly onOpenSavedDrawer?: () => void;
  readonly onSavePreset?: (input: SwarmSavePresetInput) => void | Promise<void>;
  readonly onLaunch: (input: SwarmRunInput) => void | Promise<void>;
}

function slotLimits(pattern: SwarmPattern): { readonly min: number; readonly max: number } {
  return pattern === "review" ? { min: 2, max: 5 } : { min: 2, max: 10 };
}

function createInitialSlots(
  environments: ReadonlyArray<SwarmEnvironmentOption>,
  providers: ReadonlyArray<SwarmProviderOption>,
): SwarmAgentSlot[] {
  const envId = environments[0]?.environmentId ?? ("local" as EnvironmentId);
  const firstProvider = providers[0];
  const secondProvider = providers[1] ?? firstProvider;
  const firstInstanceId = firstProvider?.instanceId ?? ("claudeAgent" as ProviderInstanceId);
  const secondInstanceId = secondProvider?.instanceId ?? firstInstanceId;
  const firstModel = firstProvider?.models[0]?.slug ?? "claude-sonnet-4-6";
  const secondModel = secondProvider?.models[0]?.slug ?? firstModel;

  return [
    {
      slotId: "slot-1",
      roleName: "Analyst",
      instructions: "Analyze the prompt deeply and present structured reasoning.",
      environmentId: envId,
      instanceId: firstInstanceId,
      model: firstModel,
    },
    {
      slotId: "slot-2",
      roleName: "Reviewer",
      instructions: "Challenge assumptions, surface edge cases, and test counter-arguments.",
      environmentId: envId,
      instanceId: secondInstanceId,
      model: secondModel,
    },
  ];
}

export function SwarmModeDialog(props: SwarmModeDialogProps) {
  // Keep DialogPopup stably mounted inside Dialog so Base UI cleans up its forceRender backdrop
  // cleanly on close (never remounting DialogPopup via a key tied to `props.open`).
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <SwarmModeDialogInner {...props} />
    </Dialog>
  );
}

function SwarmModeDialogInner(props: SwarmModeDialogProps) {
  const [prompt, setPrompt] = useState(props.initialPrompt ?? "");
  const [pattern, setPattern] = useState<SwarmPattern>(props.initialPreset?.pattern ?? "review");
  const [contextPolicy, setContextPolicy] = useState<SwarmContextPolicy>(
    props.initialPreset?.contextPolicy ?? "isolated",
  );
  const [slots, setSlots] = useState<SwarmAgentSlot[]>(() =>
    props.initialPreset?.agents
      ? [...props.initialPreset.agents]
      : createInitialSlots(props.environments, props.providers),
  );
  const nextSlotSeqRef = useRef(slots.length + 1);
  const [presetName, setPresetName] = useState("");
  const [showSaveInput, setShowSaveInput] = useState(false);

  const wasOpenRef = useRef(props.open);
  useEffect(() => {
    const justOpened = props.open && !wasOpenRef.current;
    wasOpenRef.current = props.open;
    if (!justOpened) return;
    setPrompt(props.initialPrompt ?? "");
    setPattern(props.initialPreset?.pattern ?? "review");
    setContextPolicy(props.initialPreset?.contextPolicy ?? "isolated");
    const nextSlots = props.initialPreset?.agents
      ? [...props.initialPreset.agents]
      : createInitialSlots(props.environments, props.providers);
    setSlots(nextSlots);
    nextSlotSeqRef.current = nextSlots.length + 1;
    setPresetName("");
    setShowSaveInput(false);
  }, [props.environments, props.initialPreset, props.initialPrompt, props.open, props.providers]);

  const limits = slotLimits(pattern);
  const canAddSlot = slots.length < limits.max;
  const canRemoveSlot = slots.length > limits.min;

  const handlePatternChange = (nextPattern: SwarmPattern) => {
    setPattern(nextPattern);
    const nextLimits = slotLimits(nextPattern);
    if (slots.length > nextLimits.max) {
      setSlots((prev) => prev.slice(0, nextLimits.max));
    }
  };

  const handleAddSlot = () => {
    if (!canAddSlot) return;
    const seq = nextSlotSeqRef.current;
    nextSlotSeqRef.current += 1;
    const defaultEnv =
      slots[0]?.environmentId ?? props.environments[0]?.environmentId ?? ("local" as EnvironmentId);
    const provider = props.providers[slots.length % Math.max(1, props.providers.length)];
    const instanceId =
      provider?.instanceId ?? slots[0]?.instanceId ?? ("claudeAgent" as ProviderInstanceId);
    const model = provider?.models[0]?.slug ?? slots[0]?.model ?? "claude-sonnet-4-6";
    setSlots((prev) => [
      ...prev,
      {
        slotId: `slot-${seq}`,
        roleName: `Agent ${prev.length + 1}`,
        instructions: "",
        environmentId: defaultEnv,
        instanceId,
        model,
      },
    ]);
  };

  const handleRemoveSlot = (index: number) => {
    if (!canRemoveSlot) return;
    setSlots((prev) => prev.filter((_, idx) => idx !== index));
  };

  const updateSlot = (index: number, patch: Partial<SwarmAgentSlot>) => {
    setSlots((prev) => prev.map((slot, idx) => (idx === index ? { ...slot, ...patch } : slot)));
  };

  const validationError = (() => {
    if (prompt.trim().length === 0) return "Enter a prompt to launch the swarm.";
    if (slots.length < limits.min || slots.length > limits.max) {
      return `${pattern === "review" ? "Review" : "Compare"} swarms require ${limits.min}–${limits.max} agents.`;
    }
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i]!;
      if (slot.roleName.trim().length === 0) return `Agent #${i + 1} needs a role name.`;
      if (slot.model.trim().length === 0) return `Agent "${slot.roleName}" needs a model.`;
    }
    return null;
  })();

  const handleLaunch = () => {
    if (validationError !== null || props.launching) return;
    void props.onLaunch({
      prompt: prompt.trim(),
      pattern,
      contextPolicy,
      agents: slots,
      ...(props.projectId ? { projectId: props.projectId } : {}),
    });
  };

  const handleSaveTeam = () => {
    if (!props.onSavePreset || presetName.trim().length === 0) return;
    void props.onSavePreset({
      name: presetName.trim(),
      description: `${pattern === "review" ? "Review" : "Compare"} swarm (${slots.length} agents)`,
      pattern,
      contextPolicy,
      agents: slots,
    });
    setPresetName("");
    setShowSaveInput(false);
  };

  return (
    <DialogPopup className="max-w-3xl">
      <DialogHeader>
        <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
          <DialogTitle>Swarm Mode</DialogTitle>
          <div className="flex items-center gap-2">
            {props.onOpenSavedDrawer ? (
              <Button size="xs" variant="outline" onClick={props.onOpenSavedDrawer}>
                <FolderOpenIcon aria-hidden />
                Saved Swarms
              </Button>
            ) : null}
            {props.onSavePreset ? (
              <Button size="xs" variant="ghost" onClick={() => setShowSaveInput((prev) => !prev)}>
                <BookmarkPlusIcon aria-hidden />
                Save team
              </Button>
            ) : null}
          </div>
        </div>
        <DialogDescription>
          Send one prompt to a multi-agent team across local and frontier models.
        </DialogDescription>
      </DialogHeader>

      <DialogPanel>
        {props.error ? (
          <Alert variant="error">
            <AlertDescription>{props.error}</AlertDescription>
          </Alert>
        ) : null}

        {props.pendingConsent && props.onResolveConsent ? (
          <OutboundMemoryConsentBanner
            request={props.pendingConsent}
            pending={props.resolvingConsent ?? false}
            errorMessage={props.consentError ?? null}
            onResolve={props.onResolveConsent}
          />
        ) : null}

        {showSaveInput && props.onSavePreset ? (
          <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 p-2.5">
            <Input
              size="sm"
              placeholder="Team name (e.g. Architecture Review)"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              aria-label="Team name"
            />
            <Button size="sm" disabled={presetName.trim().length === 0} onClick={handleSaveTeam}>
              Save
            </Button>
          </div>
        ) : null}

        {props.savedPresets && props.savedPresets.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Presets:</span>
            {props.savedPresets.map((preset) => (
              <Button
                key={preset.id}
                size="xs"
                variant="outline"
                onClick={() => {
                  setPattern(preset.pattern);
                  setContextPolicy(preset.contextPolicy);
                  const readyProviders = props.providers.filter(
                    (provider) => provider.models.length > 0,
                  );
                  const fallbackEnvId =
                    props.environments[0]?.environmentId ?? preset.agents[0]?.environmentId;
                  const resolvedSlots = preset.agents.map((agent, slotIdx) => {
                    const matchedProvider = props.providers.find(
                      (p) => p.instanceId === agent.instanceId && p.models.length > 0,
                    );
                    const targetProvider =
                      matchedProvider ??
                      (readyProviders.length > 0
                        ? readyProviders[slotIdx % readyProviders.length]
                        : undefined);
                    const envValid = props.environments.some(
                      (env) => env.environmentId === agent.environmentId,
                    );
                    const resolvedEnvironmentId = envValid
                      ? agent.environmentId
                      : (fallbackEnvId ?? agent.environmentId);
                    if (!targetProvider) {
                      return { ...agent, environmentId: resolvedEnvironmentId };
                    }
                    const modelValid = targetProvider.models.some((m) => m.slug === agent.model);
                    return {
                      ...agent,
                      environmentId: resolvedEnvironmentId,
                      instanceId: targetProvider.instanceId,
                      model: modelValid
                        ? agent.model
                        : (targetProvider.models[0]?.slug ?? agent.model),
                    };
                  });
                  setSlots(resolvedSlots);
                }}
              >
                {preset.name}
              </Button>
            ))}
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="swarm-prompt-input">Prompt</Label>
          <Textarea
            id="swarm-prompt-input"
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Ask one question or describe a task for the swarm..."
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label>Swarm Pattern</Label>
            <div className="flex gap-2" role="radiogroup" aria-label="Swarm Pattern">
              <Button
                size="sm"
                variant={pattern === "review" ? "default" : "outline"}
                onClick={() => handlePatternChange("review")}
              >
                Review (2–5)
              </Button>
              <Button
                size="sm"
                variant={pattern === "compare" ? "default" : "outline"}
                onClick={() => handlePatternChange("compare")}
              >
                Compare (2–10)
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {pattern === "review"
                ? "Independent drafts → cross-review & disagreement flags → synthesized answer."
                : "Independent parallel replies side-by-side with zero cross-reading."}
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>Context &amp; Tools</Label>
            <div className="flex gap-2" role="radiogroup" aria-label="Context Policy">
              <Button
                size="sm"
                variant={contextPolicy === "isolated" ? "default" : "outline"}
                onClick={() => setContextPolicy("isolated")}
              >
                <LockIcon aria-hidden />
                Isolated / Prompt-only
              </Button>
              <Button
                size="sm"
                variant={contextPolicy === "tools_research" ? "default" : "outline"}
                onClick={() => setContextPolicy("tools_research")}
              >
                <WrenchIcon aria-hidden />
                Tool-Enabled Research
              </Button>
            </div>
          </div>
        </div>

        <Alert variant={contextPolicy === "isolated" ? "info" : "warning"}>
          {contextPolicy === "isolated" ? <LockIcon aria-hidden /> : <WrenchIcon aria-hidden />}
          <AlertTitle>
            {contextPolicy === "isolated" ? "Isolated / Prompt-only" : "Tool-Enabled Research"}
          </AlertTitle>
          <AlertDescription>
            {contextPolicy === "isolated"
              ? "Prompt-only: excludes chat history, files, memory, and tools."
              : "Grants read-only repo and research tools within project confinement (approval-required floor)."}
          </AlertDescription>
        </Alert>

        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">Agent Slots</span>
              <Badge variant="secondary" size="sm">
                {slots.length}/{limits.max}
              </Badge>
            </div>
            <Button size="xs" variant="outline" disabled={!canAddSlot} onClick={handleAddSlot}>
              <PlusIcon aria-hidden />
              Add agent
            </Button>
          </div>

          <div className="flex flex-col gap-2.5">
            {slots.map((slot, index) => {
              const providerOption = props.providers.find((p) => p.instanceId === slot.instanceId);
              const modelOptions = providerOption?.models ?? [];

              return (
                <div
                  key={slot.slotId}
                  data-swarm-slot-index={index}
                  className="flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/20 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-44 flex-1">
                      <Input
                        size="sm"
                        value={slot.roleName}
                        onChange={(e) => updateSlot(index, { roleName: e.target.value })}
                        placeholder="Role name"
                        aria-label={`Agent ${index + 1} role name`}
                      />
                    </div>
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      disabled={!canRemoveSlot}
                      title={
                        canRemoveSlot
                          ? `Remove agent ${index + 1}`
                          : "At least 2 agents are required for a swarm."
                      }
                      aria-label={`Remove agent ${index + 1}`}
                      onClick={() => handleRemoveSlot(index)}
                    >
                      <Trash2Icon aria-hidden />
                    </Button>
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <Select
                      value={slot.environmentId}
                      onValueChange={(value) => {
                        if (value) updateSlot(index, { environmentId: value as EnvironmentId });
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={`Agent ${index + 1} environment`}>
                        <SelectValue>
                          {props.environments.find((e) => e.environmentId === slot.environmentId)
                            ?.label ?? slot.environmentId}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {props.environments.map((env) => (
                          <SelectItem key={env.environmentId} value={env.environmentId}>
                            {env.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>

                    <Select
                      value={slot.instanceId}
                      onValueChange={(value) => {
                        if (!value) return;
                        const nextInstanceId = value as ProviderInstanceId;
                        const nextProvider = props.providers.find(
                          (p) => p.instanceId === nextInstanceId,
                        );
                        const nextModel = nextProvider?.models[0]?.slug ?? slot.model;
                        updateSlot(index, {
                          instanceId: nextInstanceId,
                          model: nextModel,
                        });
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={`Agent ${index + 1} provider`}>
                        <SelectValue>{providerOption?.label ?? slot.instanceId}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {props.providers.map((provider) => (
                          <SelectItem key={provider.instanceId} value={provider.instanceId}>
                            {provider.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>

                    {modelOptions.length > 0 ? (
                      <Select
                        value={slot.model}
                        onValueChange={(value) => {
                          if (value) updateSlot(index, { model: value });
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={`Agent ${index + 1} model`}>
                          <SelectValue>
                            {modelOptions.find((m) => m.slug === slot.model)?.name ?? slot.model}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {modelOptions.map((m) => (
                            <SelectItem key={m.slug} value={m.slug}>
                              {m.name}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    ) : (
                      <Input
                        size="sm"
                        value={slot.model}
                        onChange={(e) => updateSlot(index, { model: e.target.value })}
                        placeholder="Model ID"
                        aria-label={`Agent ${index + 1} model`}
                      />
                    )}
                  </div>

                  <Input
                    size="sm"
                    value={slot.instructions}
                    onChange={(e) => updateSlot(index, { instructions: e.target.value })}
                    placeholder="Role instructions (optional)"
                    aria-label={`Agent ${index + 1} instructions`}
                  />
                </div>
              );
            })}
          </div>
        </div>
      </DialogPanel>

      <DialogFooter>
        <Button variant="outline" onClick={() => props.onOpenChange(false)}>
          Cancel
        </Button>
        <Button
          disabled={
            validationError !== null ||
            props.launching ||
            Boolean(props.pendingConsent) ||
            props.resolvingConsent
          }
          onClick={handleLaunch}
        >
          <PlayIcon aria-hidden />
          {props.launching
            ? "Launching Swarm…"
            : `Launch ${pattern === "review" ? "Review" : "Compare"} Swarm`}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
}
