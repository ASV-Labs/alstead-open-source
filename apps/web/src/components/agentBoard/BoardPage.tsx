import type {
  Agent,
  AgentBoardMutation,
  AgentBoardSnapshot,
  AgentId,
  AgentPermissionMode,
  BoardCard,
  EnvironmentId,
  ProjectId,
} from "@alstead/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ExternalLinkIcon,
  MessageCircleIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SendIcon,
} from "lucide-react";
import { useMemo, useState } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspaceBackButton } from "../WorkspaceBackButton";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AgentFace } from "./AgentFace";
import { ASV_LABS_AI_URL } from "./agentTemplates";
import {
  BOARD_COLUMNS,
  PERMISSION_MODE_LABELS,
  agentStatus,
  boardColumns,
  cardStatusLine,
} from "./boardView.logic";
import { THREAD_LIGHT_TEXT, ThreadLightDot } from "../ThreadLight";
import { AlsteadOnlineCards } from "./AlsteadOnlineCards";
import { HireAgentDialog } from "./HireAgentDialog";

const UNASSIGNED = "__unassigned__";
const INHERIT = "__inherit__";
const MODES: AgentPermissionMode[] = ["approval-required", "auto", "full-access"];
const EMPTY_SNAPSHOT: AgentBoardSnapshot = { agents: [], cards: [], projectSettings: [] };

/**
 * The agents board: a strip of hired agents above Today / Doing / Waiting /
 * Done for one project. Cards run as ordinary Workshop threads, so everything
 * an agent does stays visible in the sidebar like any other chat.
 */
export function BoardPage() {
  const environmentId = usePrimaryEnvironmentId();
  if (environmentId === null) {
    return (
      <BoardShell>
        <p className="p-6 text-sm text-muted-foreground">Connect to a computer to use the board.</p>
      </BoardShell>
    );
  }
  return <BoardForEnvironment environmentId={environmentId} />;
}

function BoardShell({
  children,
  actions,
}: {
  children: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <SidebarInset className="h-dvh min-h-0 min-w-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} className="bg-background">
          <WorkspaceBackButton />
          <WorkspaceBreadcrumb ariaLabel="Board" className="min-w-0 flex-1 overflow-hidden">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">Board</h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">{actions}</div>
        </WorkspacePageHeader>
        {children}
      </div>
    </SidebarInset>
  );
}

function BoardForEnvironment({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const navigate = useNavigate();
  const query = useEnvironmentQuery(serverEnvironment.agentBoardLive({ environmentId, input: {} }));
  const snapshot = query.data ?? EMPTY_SNAPSHOT;
  const allProjects = useProjects();
  const projects = useMemo(
    () => allProjects.filter((p) => p.environmentId === environmentId && !p.isScratch),
    [allProjects, environmentId],
  );
  const [pickedProjectId, setPickedProjectId] = useState<ProjectId | null>(null);
  const projectId = pickedProjectId ?? projects[0]?.id ?? null;
  const [hireOpen, setHireOpen] = useState(false);
  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const [agentFilter, setAgentFilter] = useState<AgentId | null>(null);

  const mutateCommand = useAtomCommand(serverEnvironment.mutateAgentBoard, {
    label: "board change",
  });
  const mutate = async (input: AgentBoardMutation) => {
    const result = await mutateCommand({ environmentId, input });
    return result._tag === "Success";
  };
  /** Opens the agent's chat for the project on screen, starting it the first time. */
  const openChat = async (agent: Agent, chatProjectId: ProjectId) => {
    const result = await mutateCommand({
      environmentId,
      input: { type: "openAgentChat", input: { id: agent.id, projectId: chatProjectId } },
    });
    if (result._tag !== "Success") return;
    const threadId = result.value.snapshot.agents
      .find((candidate) => candidate.id === agent.id)
      ?.chats?.find((chat) => chat.projectId === chatProjectId)?.threadId;
    if (threadId !== undefined) {
      void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
    }
  };

  const activeAgents = snapshot.agents.filter((a) => !a.retired);
  const columns = boardColumns(snapshot, projectId);
  const visible = (card: BoardCard) => agentFilter === null || card.agentId === agentFilter;
  const projectMode =
    snapshot.projectSettings.find((s) => s.projectId === projectId)?.permissionMode ?? null;
  const openCard = snapshot.cards.find((c) => c.id === openCardId) ?? null;

  return (
    <BoardShell
      actions={
        <>
          <a
            href={ASV_LABS_AI_URL}
            target="_blank"
            rel="noreferrer"
            className="hidden items-center gap-1 text-xs text-muted-foreground hover:text-foreground sm:flex"
          >
            Agent guides <ExternalLinkIcon className="size-3" />
          </a>
          <Button size="sm" onClick={() => setHireOpen(true)}>
            <PlusIcon /> Hire an agent
          </Button>
        </>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-(--workspace-gutter-start) pb-6 pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={projectId ?? ""}
            onValueChange={(value) => setPickedProjectId(value as ProjectId)}
          >
            <SelectTrigger size="sm" className="w-full max-w-full sm:w-56" aria-label="Project">
              <SelectValue>
                {projects.find((p) => p.id === projectId)?.title ?? "Pick a project"}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {projects.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {projectId !== null ? (
            <Select
              value={projectMode ?? INHERIT}
              onValueChange={(value) =>
                void mutate({
                  type: "setProjectMode",
                  input: {
                    projectId,
                    permissionMode: value === INHERIT ? null : (value as AgentPermissionMode),
                  },
                })
              }
            >
              <SelectTrigger
                size="sm"
                className="w-full max-w-full sm:w-52"
                aria-label="Asking for this project"
              >
                <SelectValue>
                  {projectMode === null
                    ? "Asking: each agent's default"
                    : `Asking: ${PERMISSION_MODE_LABELS[projectMode]}`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={INHERIT}>Each agent's default</SelectItem>
                {MODES.map((m) => (
                  <SelectItem key={m} value={m}>
                    {PERMISSION_MODE_LABELS[m]} for this project
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {query.isPending && query.data === null && query.error === null ? (
            <span className="text-xs text-muted-foreground" role="status">
              Loading…
            </span>
          ) : null}
        </div>

        {query.error !== null && query.data !== null ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <span>Could not refresh the board: {query.error}</span>
            <Button size="xs" variant="outline" onClick={() => query.refresh()}>
              Retry
            </Button>
          </div>
        ) : null}

        {query.error !== null && query.data === null ? (
          <div
            role="alert"
            className="flex flex-col items-start gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
          >
            <p className="text-destructive">Could not load the board: {query.error}</p>
            <Button size="sm" variant="outline" onClick={() => query.refresh()}>
              Retry
            </Button>
          </div>
        ) : (
          <>
            <AgentStrip
              agents={activeAgents}
              snapshot={snapshot}
              filter={agentFilter}
              onFilter={(id) => setAgentFilter((cur) => (cur === id ? null : id))}
              onTogglePaused={(agent) =>
                void mutate({
                  type: "setAgentPaused",
                  input: { id: agent.id, paused: !agent.paused },
                })
              }
              chatProjectId={projectId}
              onChat={(agent, chatProjectId) => void openChat(agent, chatProjectId)}
              onHire={() => setHireOpen(true)}
            />

            {projectId === null ? (
              <p className="text-sm text-muted-foreground">
                Add a project in Workshop first; cards belong to a project.
              </p>
            ) : (
              <Composer
                agents={activeAgents}
                onSubmit={(card) => mutate({ type: "createCard", input: { projectId, ...card } })}
              />
            )}

            <div className="grid min-h-0 grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
              {BOARD_COLUMNS.map((column) => {
                const cards = columns[column.key].filter(visible);
                return (
                  <section
                    key={column.key}
                    className="flex min-h-40 flex-col gap-2 rounded-xl bg-muted/40 p-2.5 backdrop-blur-sm"
                  >
                    <h2 className="flex items-center justify-between px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {column.title}
                      <span>{cards.length}</span>
                    </h2>
                    {cards.map((card) => (
                      <CardTile
                        key={card.id}
                        card={card}
                        snapshot={snapshot}
                        onOpen={() => setOpenCardId(card.id)}
                      />
                    ))}
                  </section>
                );
              })}
            </div>
          </>
        )}

        <AlsteadOnlineCards environmentId={environmentId} />
      </div>

      {hireOpen ? (
        <HireAgentDialog
          open
          onOpenChange={setHireOpen}
          environmentId={environmentId}
          projectIds={projects.map((p) => p.id)}
        />
      ) : null}
      {openCard !== null ? (
        <CardDialog
          card={openCard}
          snapshot={snapshot}
          onClose={() => setOpenCardId(null)}
          mutate={mutate}
          onOpenThread={(threadId) => {
            setOpenCardId(null);
            void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
          }}
        />
      ) : null}
    </BoardShell>
  );
}

function AgentStrip({
  agents,
  snapshot,
  filter,
  onFilter,
  onTogglePaused,
  chatProjectId,
  onChat,
  onHire,
}: {
  readonly agents: ReadonlyArray<Agent>;
  readonly snapshot: AgentBoardSnapshot;
  readonly filter: AgentId | null;
  readonly onFilter: (id: AgentId) => void;
  readonly onTogglePaused: (agent: Agent) => void;
  /** The project on screen. An agent can be chatted with about a project it works on. */
  readonly chatProjectId: ProjectId | null;
  readonly onChat: (agent: Agent, projectId: ProjectId) => void;
  readonly onHire: () => void;
}) {
  if (agents.length === 0) {
    return (
      <button
        type="button"
        onClick={onHire}
        className="rounded-xl border border-dashed p-4 text-left text-sm hover:bg-accent"
      >
        <span className="block font-medium">No agents yet</span>
        <span className="text-muted-foreground">
          Hire one from a template — a CTO, a Chief of Staff, a researcher — and hand it cards.
        </span>
      </button>
    );
  }
  return (
    <div className="flex gap-2 overflow-x-auto pb-1">
      {agents.map((agent) => {
        const status = agentStatus(agent, snapshot);
        return (
          <div
            key={agent.id}
            className={cn(
              "group flex shrink-0 items-center gap-2 rounded-xl border bg-card/80 py-1.5 pl-1.5 pr-1 backdrop-blur-sm",
              filter === agent.id && "border-primary",
            )}
          >
            <button
              type="button"
              className="flex items-center gap-2 text-left"
              aria-pressed={filter === agent.id}
              aria-label={`Show only ${agent.name}'s cards`}
              onClick={() => onFilter(agent.id)}
            >
              <span className="relative shrink-0">
                <AgentFace face={agent.face} size={30} />
                {status.light ? (
                  <ThreadLightDot
                    light={status.light}
                    className="absolute -right-0.5 -bottom-0.5 ring-2 ring-card"
                  />
                ) : null}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium leading-tight">{agent.name}</span>
                <span
                  className={cn(
                    "block text-xs leading-tight",
                    status.light
                      ? THREAD_LIGHT_TEXT[status.light.tone]
                      : "text-muted-foreground/60",
                  )}
                >
                  {status.label} · {PERMISSION_MODE_LABELS[agent.defaultPermissionMode]}
                </span>
              </span>
            </button>
            {chatProjectId !== null && agent.projectIds.includes(chatProjectId) ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Chat with ${agent.name}`}
                      onClick={() => onChat(agent, chatProjectId)}
                    />
                  }
                >
                  <MessageCircleIcon />
                </TooltipTrigger>
                <TooltipPopup side="top">{`Chat with ${agent.name}`}</TooltipPopup>
              </Tooltip>
            ) : null}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={agent.paused ? `Resume ${agent.name}` : `Pause ${agent.name}`}
              onClick={() => onTogglePaused(agent)}
            >
              {agent.paused ? <PlayIcon /> : <PauseIcon />}
            </Button>
          </div>
        );
      })}
    </div>
  );
}

function Composer({
  agents,
  onSubmit,
}: {
  readonly agents: ReadonlyArray<Agent>;
  readonly onSubmit: (card: {
    title: string;
    doneWhen: string;
    agentId: AgentId | null;
  }) => Promise<boolean>;
}) {
  const [title, setTitle] = useState("");
  const [doneWhen, setDoneWhen] = useState("");
  const [agentId, setAgentId] = useState<AgentId | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = title.trim().length > 0 && doneWhen.trim().length > 0 && !busy;

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    const ok = await onSubmit({ title: title.trim(), doneWhen: doneWhen.trim(), agentId });
    setBusy(false);
    if (ok) {
      setTitle("");
      setDoneWhen("");
    }
  };

  return (
    <form
      className="flex flex-col gap-2 rounded-xl border bg-card/80 p-2.5 backdrop-blur-sm lg:flex-row lg:items-center"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Input
        aria-label="What needs doing"
        placeholder="Hand off a card: what needs doing?"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        className="lg:flex-[2]"
      />
      <Input
        aria-label="Done when"
        placeholder="Done when…"
        value={doneWhen}
        onChange={(e) => setDoneWhen(e.target.value)}
        className="lg:flex-[2]"
      />
      <AgentSelect agents={agents} value={agentId} onChange={setAgentId} className="lg:w-48" />
      <Button type="submit" size="sm" disabled={!ready}>
        <SendIcon /> Hand off
      </Button>
    </form>
  );
}

function AgentSelect({
  agents,
  value,
  onChange,
  className,
}: {
  readonly agents: ReadonlyArray<Agent>;
  readonly value: AgentId | null;
  readonly onChange: (id: AgentId | null) => void;
  readonly className?: string;
}) {
  const current = agents.find((a) => a.id === value);
  return (
    <Select
      value={value ?? UNASSIGNED}
      onValueChange={(v) => onChange(v === UNASSIGNED ? null : (v as AgentId))}
    >
      <SelectTrigger size="sm" className={className} aria-label="Agent">
        <SelectValue>
          {current ? (
            <span className="flex items-center gap-1.5">
              <AgentFace face={current.face} size={16} />
              {current.name}
            </span>
          ) : (
            "Unassigned"
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value={UNASSIGNED}>Unassigned</SelectItem>
        {agents.map((a) => (
          <SelectItem key={a.id} value={a.id}>
            <AgentFace face={a.face} size={16} />
            {a.name} · {a.job}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function CardTile({
  card,
  snapshot,
  onOpen,
}: {
  readonly card: BoardCard;
  readonly snapshot: AgentBoardSnapshot;
  readonly onOpen: () => void;
}) {
  const agent = snapshot.agents.find((a) => a.id === card.agentId);
  const needsYou = card.status === "waiting" && card.waitingOn?.type === "you";
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border bg-card p-2.5 text-left shadow-xs hover:bg-accent",
        needsYou && "border-warning/60",
      )}
    >
      <span className="line-clamp-2 text-sm font-medium">{card.title}</span>
      <span className="line-clamp-1 text-xs text-muted-foreground">Done when {card.doneWhen}</span>
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {agent ? <AgentFace face={agent.face} size={16} /> : null}
        <span className={cn("truncate", needsYou && "text-warning")}>
          {cardStatusLine(card, snapshot)}
        </span>
        {card.parentCardId !== null ? <span className="ml-auto shrink-0">↳ hand-off</span> : null}
      </span>
    </button>
  );
}

function CardDialog({
  card,
  snapshot,
  onClose,
  mutate,
  onOpenThread,
}: {
  readonly card: BoardCard;
  readonly snapshot: AgentBoardSnapshot;
  readonly onClose: () => void;
  readonly mutate: (input: AgentBoardMutation) => Promise<boolean>;
  readonly onOpenThread: (threadId: NonNullable<BoardCard["threadId"]>) => void;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const agents = snapshot.agents.filter((a) => !a.retired);
  const waitingReason = card.waitingOn?.type === "you" ? card.waitingOn.reason : null;
  const parent = snapshot.cards.find((c) => c.id === card.parentCardId);

  const runAction = async (input: AgentBoardMutation) => {
    if (busy) return;
    setBusy(true);
    const ok = await mutate(input);
    setBusy(false);
    if (ok) {
      onClose();
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{card.title}</DialogTitle>
          <DialogDescription>{cardStatusLine(card, snapshot)}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4 text-sm">
            <div>
              <div className="text-xs font-medium text-muted-foreground">Done when</div>
              <div>{card.doneWhen}</div>
            </div>
            {card.notes ? (
              <div>
                <div className="text-xs font-medium text-muted-foreground">Notes</div>
                <div className="whitespace-pre-wrap">{card.notes}</div>
              </div>
            ) : null}
            {parent ? (
              <div className="text-xs text-muted-foreground">Handed off from “{parent.title}”</div>
            ) : null}
            {card.waitingOn?.type === "you" && card.waitingOn.message ? (
              <div className="rounded-lg bg-warning-surface p-2.5 text-warning-foreground">
                {card.waitingOn.message}
              </div>
            ) : null}

            {card.status !== "done" ? (
              <div className="grid grid-cols-2 gap-2">
                <AgentSelect
                  agents={agents}
                  value={card.agentId}
                  onChange={(agentId) =>
                    void mutate({ type: "updateCard", input: { id: card.id, agentId } })
                  }
                />
                <Select
                  value={card.permissionMode ?? INHERIT}
                  onValueChange={(v) =>
                    void mutate({
                      type: "updateCard",
                      input: {
                        id: card.id,
                        permissionMode: v === INHERIT ? null : (v as AgentPermissionMode),
                      },
                    })
                  }
                >
                  <SelectTrigger size="sm" aria-label="Asking for this card">
                    <SelectValue>
                      {card.permissionMode === null
                        ? "Asking: inherited"
                        : PERMISSION_MODE_LABELS[card.permissionMode]}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={INHERIT}>Inherit project / agent</SelectItem>
                    {MODES.map((m) => (
                      <SelectItem key={m} value={m}>
                        {PERMISSION_MODE_LABELS[m]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            {waitingReason === "review" ? (
              <Textarea
                aria-label="What should change"
                placeholder="What should change? (only needed to send it back)"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={3}
              />
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {card.threadId !== null ? (
            <Button variant="outline" disabled={busy} onClick={() => onOpenThread(card.threadId!)}>
              Open thread
            </Button>
          ) : null}
          {card.status === "today" || card.status === "waiting" ? (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void runAction({ type: "moveCard", input: { id: card.id, status: "archived" } })
              }
            >
              Archive
            </Button>
          ) : null}
          {card.status === "done" ? (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void runAction({ type: "moveCard", input: { id: card.id, status: "archived" } })
              }
            >
              Archive
            </Button>
          ) : null}
          {waitingReason === "start" ? (
            <Button
              disabled={busy}
              onClick={() => void runAction({ type: "startCard", input: { id: card.id } })}
            >
              <PlayIcon /> Start
            </Button>
          ) : null}
          {waitingReason === "review" ? (
            <>
              <Button
                variant="outline"
                disabled={busy || note.trim().length === 0}
                onClick={() =>
                  void runAction({
                    type: "reviewCard",
                    input: { id: card.id, decision: "send_back", note: note.trim() },
                  })
                }
              >
                Send back
              </Button>
              <Button
                disabled={busy}
                onClick={() =>
                  void runAction({
                    type: "reviewCard",
                    input: { id: card.id, decision: "accept" },
                  })
                }
              >
                Accept
              </Button>
            </>
          ) : null}
          {waitingReason === "failed" || waitingReason === "blocked" ? (
            <Button
              disabled={busy}
              onClick={() =>
                void runAction({ type: "moveCard", input: { id: card.id, status: "today" } })
              }
            >
              Try again
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
