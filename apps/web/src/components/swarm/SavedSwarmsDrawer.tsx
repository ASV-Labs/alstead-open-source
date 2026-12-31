import type {
  EnvironmentId,
  ProviderInstanceId,
  SavedSwarmPreset,
  SwarmAgentSlot,
  SwarmContextPolicy,
  SwarmPattern,
  SwarmSavePresetInput,
} from "@alstead/contracts";
import { CopyIcon, PencilIcon, PlayIcon, PlusIcon, SparklesIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Textarea } from "../ui/textarea";

export interface SavedSwarmsDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly presets: ReadonlyArray<SavedSwarmPreset>;
  readonly defaultEnvironmentId?: EnvironmentId;
  readonly defaultInstanceId?: ProviderInstanceId;
  readonly defaultModel?: string;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onSelectPreset: (preset: SavedSwarmPreset) => void;
  readonly onSavePreset: (input: SwarmSavePresetInput) => void | Promise<void>;
  readonly onDeletePreset: (id: string) => void | Promise<void>;
}

interface EditorDraft {
  readonly id?: string;
  readonly name: string;
  readonly description: string;
  readonly pattern: SwarmPattern;
  readonly contextPolicy: SwarmContextPolicy;
  readonly agents: ReadonlyArray<SwarmAgentSlot>;
}

function makeStarterDraft(props: SavedSwarmsDrawerProps): EditorDraft {
  const environmentId = props.defaultEnvironmentId ?? ("local" as EnvironmentId);
  const instanceId = props.defaultInstanceId ?? ("claudeAgent" as ProviderInstanceId);
  const model = props.defaultModel ?? "claude-sonnet-4-6";
  return {
    name: "",
    description: "",
    pattern: "review",
    contextPolicy: "isolated",
    agents: [
      {
        slotId: "slot-1",
        roleName: "Lead Reviewer",
        instructions: "Analyze correctness and trade-offs.",
        environmentId,
        instanceId,
        model,
      },
      {
        slotId: "slot-2",
        roleName: "Challenger",
        instructions: "Identify risks and missing edge cases.",
        environmentId,
        instanceId,
        model,
      },
    ],
  };
}

export function SavedSwarmsDrawer(props: SavedSwarmsDrawerProps) {
  const [draft, setDraft] = useState<EditorDraft | null>(null);

  const builtins = props.presets.filter((preset) => preset.builtin);
  const customPresets = props.presets.filter((preset) => !preset.builtin);

  const handleSaveDraft = (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft || draft.name.trim().length === 0) return;
    void props.onSavePreset({
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim(),
      description: draft.description.trim(),
      pattern: draft.pattern,
      contextPolicy: draft.contextPolicy,
      agents: draft.agents,
    });
    setDraft(null);
  };

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetPopup side="right">
        <SheetHeader>
          <div className="flex items-center justify-between gap-2 pr-8">
            <SheetTitle>Saved Swarms</SheetTitle>
            <Button size="xs" variant="outline" onClick={() => setDraft(makeStarterDraft(props))}>
              <PlusIcon aria-hidden />
              New team
            </Button>
          </div>
          <SheetDescription>
            Built-in presets and custom multi-agent swarm configurations.
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-6 pb-6">
          {props.error ? (
            <Alert variant="error">
              <AlertDescription>{props.error}</AlertDescription>
            </Alert>
          ) : null}

          {draft !== null ? (
            <form
              onSubmit={handleSaveDraft}
              data-saved-swarm-editor="true"
              className="flex flex-col gap-3 rounded-xl border border-border bg-muted/20 p-3.5"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold">
                  {draft.id ? "Edit Custom Team" : "New Custom Team"}
                </span>
                <Button size="xs" variant="ghost" onClick={() => setDraft(null)}>
                  Cancel
                </Button>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="saved-swarm-name">Name</Label>
                <Input
                  id="saved-swarm-name"
                  size="sm"
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder="e.g. Security & Perf Review"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="saved-swarm-desc">Description</Label>
                <Textarea
                  id="saved-swarm-desc"
                  rows={2}
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  placeholder="What this team is best for..."
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="xs"
                  variant={draft.pattern === "review" ? "default" : "outline"}
                  onClick={() => setDraft({ ...draft, pattern: "review" })}
                >
                  Review
                </Button>
                <Button
                  size="xs"
                  variant={draft.pattern === "compare" ? "default" : "outline"}
                  onClick={() => setDraft({ ...draft, pattern: "compare" })}
                >
                  Compare
                </Button>
                <Button
                  size="xs"
                  variant={draft.contextPolicy === "isolated" ? "default" : "outline"}
                  onClick={() => setDraft({ ...draft, contextPolicy: "isolated" })}
                >
                  Isolated
                </Button>
                <Button
                  size="xs"
                  variant={draft.contextPolicy === "tools_research" ? "default" : "outline"}
                  onClick={() => setDraft({ ...draft, contextPolicy: "tools_research" })}
                >
                  Tools Research
                </Button>
              </div>
              <div className="flex items-center justify-between pt-1">
                <span className="text-xs text-muted-foreground">
                  {draft.agents.length} agent slots
                </span>
                <Button
                  size="xs"
                  type="submit"
                  disabled={props.busy || draft.name.trim().length === 0}
                >
                  Save Team
                </Button>
              </div>
            </form>
          ) : null}

          <section className="flex flex-col gap-2.5" aria-label="Built-in Templates">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <SparklesIcon className="size-3.5" aria-hidden />
              <span>Built-in Templates</span>
            </div>
            {builtins.map((preset) => (
              <article
                key={preset.id}
                data-saved-swarm-id={preset.id}
                className="flex flex-col gap-2 rounded-xl border border-border/70 bg-background p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-medium">{preset.name}</h3>
                    <p className="mt-0.5 text-xs text-muted-foreground">{preset.description}</p>
                  </div>
                  <Badge variant="secondary" size="sm">
                    Built-in
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge variant="outline" size="sm">
                      {preset.pattern === "review" ? "Review" : "Compare"}
                    </Badge>
                    <Badge variant="outline" size="sm">
                      {preset.contextPolicy === "isolated" ? "Prompt-only" : "Tools Research"}
                    </Badge>
                    <Badge variant="outline" size="sm">
                      {preset.agents.length} agents
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={`Clone ${preset.name}`}
                      onClick={() =>
                        setDraft({
                          name: `${preset.name} (Copy)`,
                          description: preset.description,
                          pattern: preset.pattern,
                          contextPolicy: preset.contextPolicy,
                          agents: preset.agents,
                        })
                      }
                    >
                      <CopyIcon aria-hidden />
                      Clone
                    </Button>
                    <Button
                      size="xs"
                      onClick={() => {
                        props.onSelectPreset(preset);
                      }}
                    >
                      <PlayIcon aria-hidden />
                      Use
                    </Button>
                  </div>
                </div>
              </article>
            ))}
          </section>

          <section className="flex flex-col gap-2.5" aria-label="Custom Teams">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Custom Teams
            </div>
            {customPresets.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
                No custom teams saved yet. Create one above or clone a built-in template.
              </p>
            ) : (
              customPresets.map((preset) => (
                <article
                  key={preset.id}
                  data-saved-swarm-id={preset.id}
                  className="flex flex-col gap-2 rounded-xl border border-border/70 bg-background p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="truncate text-sm font-medium">{preset.name}</h3>
                      {preset.description ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">{preset.description}</p>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant="outline" size="sm">
                        {preset.pattern === "review" ? "Review" : "Compare"}
                      </Badge>
                      <Badge variant="outline" size="sm">
                        {preset.contextPolicy === "isolated" ? "Prompt-only" : "Tools Research"}
                      </Badge>
                      <Badge variant="outline" size="sm">
                        {preset.agents.length} agents
                      </Badge>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`Edit ${preset.name}`}
                        onClick={() =>
                          setDraft({
                            id: preset.id,
                            name: preset.name,
                            description: preset.description,
                            pattern: preset.pattern,
                            contextPolicy: preset.contextPolicy,
                            agents: preset.agents,
                          })
                        }
                      >
                        <PencilIcon aria-hidden />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost-destructive"
                        disabled={props.busy}
                        aria-label={`Delete ${preset.name}`}
                        onClick={() => {
                          void props.onDeletePreset(preset.id);
                        }}
                      >
                        <Trash2Icon aria-hidden />
                      </Button>
                      <Button
                        size="xs"
                        onClick={() => {
                          props.onSelectPreset(preset);
                        }}
                      >
                        <PlayIcon aria-hidden />
                        Use
                      </Button>
                    </div>
                  </div>
                </article>
              ))
            )}
          </section>
        </div>
      </SheetPopup>
    </Sheet>
  );
}
