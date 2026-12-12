import { useAtomValue } from "@effect/atom-react";
import {
  AGENT_TEMPLATES,
  AGENT_TEMPLATE_GROUPS,
  ASV_LABS_AI_URL,
  ASV_LABS_BRIEF_BUILDER_URL,
  FEATURED_TEMPLATE_KEYS,
  templateInstructions,
  type AgentTemplate,
} from "./agentTemplates";
import {
  ProviderInstanceId,
  type AgentFaceShape,
  type AgentPermissionMode,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { useMemo, useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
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
import { AgentFace } from "./AgentFace";
import {
  FACE_PATHS,
  PERMISSION_MODE_DESCRIPTIONS,
  PERMISSION_MODE_LABELS,
} from "./boardView.logic";

const SHAPES = Object.keys(FACE_PATHS) as AgentFaceShape[];
const COLORS = ["#3fae96", "#5b8ff0", "#e8914a", "#d96aa0", "#9a7cf0", "#c9a85a"] as const;
const MODES: AgentPermissionMode[] = ["approval-required", "auto", "full-access"];
const STEPS = ["Template", "Face", "Brain", "Asking"] as const;

const BLANK: AgentTemplate = {
  key: "blank",
  group: "starter",
  name: "",
  role: "",
  description: "Name them and write the job yourself.",
  category: "Work & operations",
  mode: "auto",
  face: { shape: "blob", color: "#3fae96" },
  grokBotUrl: null,
};

/**
 * The four-step hire sheet: template, face, brain, how much the agent asks.
 * Opened with a template from the template library, it starts at Face.
 */
export function HireAgentDialog({
  open,
  onOpenChange,
  environmentId,
  projectIds,
  initialTemplateKey,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<ProjectId>;
  readonly initialTemplateKey?: string | null;
}) {
  const initial = AGENT_TEMPLATES.find((t) => t.key === initialTemplateKey) ?? null;
  const [step, setStep] = useState(initial ? 1 : 0);
  const [showAll, setShowAll] = useState(false);
  const [template, setTemplate] = useState<AgentTemplate>(initial ?? BLANK);
  const [name, setName] = useState(initial?.name ?? "");
  const [job, setJob] = useState(initial?.role ?? "");
  const [shape, setShape] = useState<AgentFaceShape>(initial?.face.shape ?? "blob");
  const [color, setColor] = useState<string>(initial?.face.color ?? COLORS[0]);
  const [mode, setMode] = useState<AgentPermissionMode>(initial?.mode ?? "auto");
  const [autoPickup, setAutoPickup] = useState(false);
  const [modelKey, setModelKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = useMemo(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(deriveProviderInstanceEntries(providers), settings, null),
      ),
    [providers, settings],
  );
  const fallback = settings.defaultModelSelection ?? null;
  const [instancePart, ...modelParts] = (modelKey ?? "").split(":");
  const activeInstanceId =
    modelKey !== null && instancePart
      ? ProviderInstanceId.make(instancePart)
      : (fallback?.instanceId ?? instanceEntries[0]?.instanceId ?? ("" as ProviderInstanceId));
  const activeModel = modelKey !== null ? modelParts.join(":") : (fallback?.model ?? "");
  const modelOptionsByInstance = useMemo(
    () => getCustomModelOptionsByInstance(settings, providers, activeInstanceId, activeModel),
    [settings, providers, activeInstanceId, activeModel],
  );

  const mutate = useAtomCommand(serverEnvironment.mutateAgentBoard, { label: "hire agent" });

  const pick = (next: AgentTemplate) => {
    setTemplate(next);
    setName(next.name);
    setJob(next.role);
    setShape(next.face.shape);
    setColor(next.face.color);
    setMode(next.mode);
    setStep(1);
  };

  const hire = async () => {
    if (saving || !name.trim() || !job.trim() || !activeModel) return;
    setSaving(true);
    const result = await mutate({
      environmentId,
      input: {
        type: "upsertAgent",
        input: {
          name: name.trim(),
          job: job.trim(),
          instructions: template.key === "blank" ? "" : templateInstructions(template),
          face: { shape, color },
          modelSelection: { instanceId: activeInstanceId, model: activeModel },
          defaultPermissionMode: mode,
          projectIds: [...projectIds],
          autoPickup,
          templateKey: template.key === "blank" ? null : template.key,
        },
      },
    });
    setSaving(false);
    if (result._tag === "Failure") return;
    setStep(4);
  };

  const featured = AGENT_TEMPLATES.filter((t) =>
    (FEATURED_TEMPLATE_KEYS as readonly string[]).includes(t.key),
  );
  const canNext =
    step === 1
      ? name.trim().length > 0 && job.trim().length > 0
      : step === 2
        ? activeModel.length > 0
        : true;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{step === 4 ? `${name} is on the team` : "Hire an agent"}</DialogTitle>
          <DialogDescription>
            {step === 4
              ? `${name} sleeps until a card is ready. Hand off a card from the board.`
              : `Step ${step + 1} of 4 · ${STEPS[step]}`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {step < 4 ? (
              <div className="flex items-center gap-3">
                <AgentFace face={{ shape, color }} size={48} />
                <div className="min-w-0">
                  <div className="truncate font-semibold">{name || "New agent"}</div>
                  <div className="truncate text-sm text-muted-foreground">
                    {job || "Their job, in one line"}
                  </div>
                </div>
              </div>
            ) : null}

            {step === 0 ? (
              <div className="space-y-3">
                {(showAll
                  ? AGENT_TEMPLATE_GROUPS.map((group) => ({
                      title: group.title,
                      note: group.note,
                      templates: AGENT_TEMPLATES.filter((t) => t.group === group.key),
                    }))
                  : [{ title: null, note: null, templates: featured }]
                ).map((section) => (
                  <div key={section.title ?? "featured"} className="space-y-2">
                    {section.title !== null ? (
                      <div className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {section.title}
                        <span className="font-normal normal-case tracking-normal">
                          {" "}
                          · {section.note}
                        </span>
                      </div>
                    ) : null}
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {section.templates.map((t) => (
                        <button
                          key={t.key}
                          type="button"
                          onClick={() => pick(t)}
                          className="flex items-start gap-2.5 rounded-lg border bg-card p-3 text-left hover:bg-accent"
                        >
                          <AgentFace face={t.face} size={28} />
                          <span className="min-w-0">
                            <span className="block text-sm font-medium">
                              {t.name} · {t.role}
                            </span>
                            <span className="line-clamp-2 block text-xs text-muted-foreground">
                              {t.description}
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => pick(BLANK)}
                    className="rounded-lg border border-dashed p-3 text-left text-sm hover:bg-accent"
                  >
                    <span className="block font-medium">Start blank</span>
                    <span className="block text-xs text-muted-foreground">
                      Name them and write the job yourself.
                    </span>
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                  {!showAll ? (
                    <button
                      type="button"
                      className="font-medium text-primary"
                      onClick={() => setShowAll(true)}
                    >
                      Browse all {AGENT_TEMPLATES.length} templates
                    </button>
                  ) : null}
                  <a
                    href={ASV_LABS_BRIEF_BUILDER_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary"
                  >
                    Build a first-agent brief ↗
                  </a>
                  <a
                    href={ASV_LABS_AI_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary"
                  >
                    ASV Labs AI guides ↗
                  </a>
                </div>
              </div>
            ) : null}

            {step === 1 ? (
              <div className="space-y-3">
                {template.sourceUrl || template.grokBotUrl ? (
                  <p className="text-xs text-muted-foreground">
                    Starts with {template.name}'s working instructions: its job, what it won't do
                    and what done means.{" "}
                    <a
                      href={template.sourceUrl ?? template.grokBotUrl ?? undefined}
                      target="_blank"
                      rel="noreferrer"
                      className="text-primary"
                    >
                      {template.sourceUrl ? "Based on this template ↗" : "Also a Grok Bot ↗"}
                    </a>
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  {SHAPES.map((s) => (
                    <button
                      key={s}
                      type="button"
                      aria-label={`${s} face`}
                      aria-pressed={s === shape}
                      onClick={() => setShape(s)}
                      className={`grid size-11 place-items-center rounded-lg border ${s === shape ? "border-foreground" : ""}`}
                    >
                      <AgentFace face={{ shape: s, color }} size={26} />
                    </button>
                  ))}
                  <span className="w-2" />
                  {COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={`Colour ${c}`}
                      aria-pressed={c === color}
                      onClick={() => setColor(c)}
                      className={`size-7 rounded-full border-2 ${c === color ? "border-foreground" : "border-transparent"}`}
                      style={{ background: c }}
                    />
                  ))}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="hire-name">Name</Label>
                  <Input
                    id="hire-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="A human name works best"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="hire-job">Job, in one line</Label>
                  <Input
                    id="hire-job"
                    value={job}
                    onChange={(e) => setJob(e.target.value)}
                    placeholder="Researches and writes briefs"
                  />
                </div>
              </div>
            ) : null}

            {step === 2 ? (
              <div className="space-y-2">
                <Label>Brain</Label>
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={activeInstanceId}
                  model={activeModel}
                  lockedProvider={null}
                  instanceEntries={instanceEntries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  isComposerOwned={false}
                  onInstanceModelChange={(instanceId, model) =>
                    setModelKey(`${instanceId}:${model}`)
                  }
                />
                <p className="text-xs text-muted-foreground">
                  Any provider Workshop can run: your plans through Claude Code, Codex, Cursor or
                  Grok, or your own keys.
                </p>
              </div>
            ) : null}

            {step === 3 ? (
              <div className="space-y-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {MODES.map((m) => (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={m === mode}
                      onClick={() => setMode(m)}
                      className={`rounded-lg border p-3 text-left ${m === mode ? "border-primary bg-primary/8" : "bg-card"}`}
                    >
                      <span className="block text-sm font-medium">{PERMISSION_MODE_LABELS[m]}</span>
                      <span className="block text-xs text-muted-foreground">
                        {PERMISSION_MODE_DESCRIPTIONS[m]}
                      </span>
                    </button>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">
                  This is {name || "the agent"}'s default. A project or a single card can change it.
                </p>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={autoPickup}
                    onChange={(e) => setAutoPickup(e.target.checked)}
                  />
                  Pick up unassigned cards in its projects when idle
                </label>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {step === 4 ? (
            <Button onClick={() => onOpenChange(false)}>Done</Button>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={step === 0}
                onClick={() => setStep((s) => Math.max(0, s - 1))}
              >
                Back
              </Button>
              {step === 3 ? (
                <Button disabled={saving} onClick={() => void hire()}>
                  Hire {name || "agent"}
                </Button>
              ) : step > 0 ? (
                <Button disabled={!canNext} onClick={() => setStep((s) => s + 1)}>
                  Next
                </Button>
              ) : null}
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
