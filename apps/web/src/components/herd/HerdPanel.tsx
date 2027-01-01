import { squashAtomCommandFailure } from "@alstead/client-runtime/state/runtime";
import { EnvironmentId, ThreadId } from "@alstead/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  ExternalLinkIcon,
  GaugeIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { newMessageId } from "~/lib/utils";
import { cn } from "~/lib/utils";
import { useProjects, useServerConfigs, useThreadShells } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import {
  buildHerdList,
  countHerdWaiting,
  resolveHerdSelection,
  stepHerdSelection,
  type HerdGroup,
  type HerdItem,
  type HerdStatus,
} from "./herdList.logic";

const GROUP_LABEL: Record<HerdGroup, string> = {
  "needs-you": "Needs you",
  finished: "Finished",
  working: "Working",
};

const STATUS_LABEL: Record<HerdStatus, string> = {
  approval: "Approval",
  input: "Question",
  failed: "Failed",
  limited: "Limited",
  working: "Working",
  done: "Done",
  ready: "",
};

function StatusIcon(props: { readonly status: HerdStatus }) {
  const className = "size-4 shrink-0";
  switch (props.status) {
    case "approval":
      return (
        <ShieldQuestionIcon aria-hidden className={cn(className, "text-warning-foreground")} />
      );
    case "input":
      return (
        <MessageCircleQuestionIcon aria-hidden className={cn(className, "text-info-foreground")} />
      );
    case "failed":
      return (
        <CircleAlertIcon aria-hidden className={cn(className, "text-destructive-foreground")} />
      );
    case "limited":
      return <GaugeIcon aria-hidden className={cn(className, "text-warning-foreground")} />;
    case "working":
      return <CircleDashedIcon aria-hidden className={cn(className, "text-muted-foreground")} />;
    case "done":
      return <CircleCheckIcon aria-hidden className={cn(className, "text-success-foreground")} />;
    default:
      return <CircleDotIcon aria-hidden className={cn(className, "text-muted-foreground/50")} />;
  }
}

function compactTime(iso: string): string {
  const label = formatRelativeTimeLabel(iso);
  if (label === "just now") return "now";
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

/** Re-renders once a minute so relative times and snooze wakes stay true. */
function useMinuteTick(): string {
  const [now, setNow] = useState(() => new Date().toISOString());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date().toISOString()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/**
 * The Herd panel's page. It runs in its own small window from the menu bar,
 * and in a browser tab at /herd for testing; the main window never shows it.
 */
export function HerdPanel(props: { readonly connected: boolean }) {
  const navigate = useNavigate();
  const herd = typeof window === "undefined" ? undefined : window.desktopBridge?.herd;
  const threads = useThreadShells();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const now = useMinuteTick();
  const items = useMemo(
    () =>
      buildHerdList(threads, {
        now,
        supportsSettlement: (environmentId) =>
          serverConfigs.get(environmentId as EnvironmentId)?.environment.capabilities
            ?.threadSettlement === true,
        supportsSnooze: (environmentId) =>
          serverConfigs.get(environmentId as EnvironmentId)?.environment.capabilities
            ?.threadSnooze === true,
      }),
    [now, serverConfigs, threads],
  );
  const projectTitles = useMemo(
    () =>
      new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project.title])),
    [projects],
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected = resolveHerdSelection(items, selectedKey);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{
    readonly kind: "sent" | "error";
    readonly text: string;
  } | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();
  const groupedItems = useMemo(() => {
    const groups: Array<{
      readonly group: HerdGroup;
      readonly entries: Array<{ readonly item: HerdItem; readonly optionId: string }>;
    }> = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      const optionId = `${listboxId}-option-${index}`;
      const previous = groups[groups.length - 1];
      if (previous && previous.group === item.group) {
        previous.entries.push({ item, optionId });
      } else {
        groups.push({ group: item.group, entries: [{ item, optionId }] });
      }
    }
    return groups;
  }, [items, listboxId]);
  const selectedOptionId = useMemo(() => {
    if (selected === null) return undefined;
    const index = items.findIndex((item) => item.key === selected.key);
    return index === -1 ? undefined : `${listboxId}-option-${index}`;
  }, [items, listboxId, selected]);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });

  const hide = useCallback(() => {
    void herd?.hide();
  }, [herd]);

  const openThread = useCallback(
    (item: HerdItem) => {
      if (herd !== undefined) {
        void herd.openThread({
          environmentId: item.thread.environmentId,
          threadId: item.thread.id,
        });
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: item.thread.environmentId, threadId: item.thread.id },
      });
    },
    [herd, navigate],
  );

  // Each time the panel opens: a fresh composer, focused, and no stale notice.
  useEffect(() => {
    const focus = () => {
      setNotice(null);
      window.requestAnimationFrame(() => composerRef.current?.focus());
    };
    focus();
    return herd?.onShown(focus);
  }, [herd]);

  useEffect(() => {
    if (selected === null) return;
    listRef.current
      ?.querySelector(`[data-herd-key="${CSS.escape(selected.key)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const send = useCallback(async () => {
    const text = draft.trim();
    if (selected === null || !selected.canReply || text.length === 0 || sending) return;
    setSending(true);
    setNotice(null);
    const thread = selected.thread;
    const result = await startTurn({
      environmentId: EnvironmentId.make(thread.environmentId),
      input: {
        threadId: ThreadId.make(thread.id),
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        // Queued like a typed follow-up: never interrupts a running turn.
        dispatchMode: "queue",
      },
    });
    setSending(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      setNotice({
        kind: "error",
        text:
          error instanceof Error && error.message ? error.message : "Could not send. Try again.",
      });
      return;
    }
    setDraft("");
    setNotice({ kind: "sent", text: `Sent to ${thread.title}` });
  }, [draft, selected, sending, startTurn]);

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      hide();
      return;
    }
    const inComposer = event.target === composerRef.current;
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && (!inComposer || event.altKey)) {
      event.preventDefault();
      setSelectedKey(
        stepHerdSelection(items, selected?.key ?? null, event.key === "ArrowDown" ? 1 : -1),
      );
      setNotice(null);
      return;
    }
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey) &&
      selected !== null &&
      !inComposer
    ) {
      event.preventDefault();
      openThread(selected);
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) {
        if (selected !== null) openThread(selected);
        return;
      }
      void send();
    }
  };

  const waiting = countHerdWaiting(items);

  return (
    <div
      data-slot="herd-panel"
      className="flex h-dvh flex-col overflow-hidden bg-sidebar text-sidebar-foreground"
      onKeyDown={handlePanelKeyDown}
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border/60 px-3">
        <span className="text-sm font-semibold">Herd</span>
        {waiting > 0 ? (
          <span className="rounded-full bg-primary/12 px-2 py-0.5 text-2xs font-medium text-primary tabular-nums">
            {waiting} waiting on you
          </span>
        ) : null}
        <span className="flex-1" />
        {herd !== undefined ? (
          <Button size="icon-sm" variant="ghost-muted" aria-label="Close" onClick={hide}>
            <XIcon />
          </Button>
        ) : null}
      </header>

      {!props.connected ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 px-8 text-center">
          <p className="text-sm font-medium">Workshop isn't connected</p>
          <p className="text-xs text-muted-foreground">Open Workshop to sign in, then come back.</p>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 px-8 text-center">
          <p className="text-sm font-medium">Nothing waiting</p>
          <p className="text-xs text-muted-foreground">
            Threads that finish or need you show up here, from every project and computer.
          </p>
        </div>
      ) : (
        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label="Threads"
          aria-activedescendant={selectedOptionId}
          className="flex-1 overflow-y-auto py-1"
        >
          {groupedItems.map(({ group, entries }) => {
            const groupLabelId = `${listboxId}-group-${group}`;
            return (
              <div key={group} role="group" aria-labelledby={groupLabelId}>
                <div
                  id={groupLabelId}
                  role="presentation"
                  className="px-3 pt-2 pb-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase"
                >
                  {GROUP_LABEL[group]}
                </div>
                {entries.map(({ item, optionId }) => {
                  const isSelected = item.key === selected?.key;
                  const project = projectTitles.get(
                    `${item.thread.environmentId}:${item.thread.projectId}`,
                  );
                  const lastMessage = item.thread.latestVisibleMessage?.text ?? null;
                  const time = item.thread.latestRun?.completedAt ?? item.thread.updatedAt;
                  return (
                    <div
                      key={item.key}
                      className={cn(
                        "group/herd-row relative mx-1.5 flex items-start rounded-md",
                        isSelected ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                      )}
                    >
                      <div
                        id={optionId}
                        role="option"
                        tabIndex={-1}
                        aria-selected={isSelected}
                        data-herd-key={item.key}
                        onClick={() => {
                          setSelectedKey(item.key);
                          setNotice(null);
                          composerRef.current?.focus();
                        }}
                        onDoubleClick={() => openThread(item)}
                        className="flex min-w-0 flex-1 cursor-default gap-2.5 rounded-md py-1.5 pr-8 pl-2"
                      >
                        <span className="pt-0.5">
                          <StatusIcon status={item.status} />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="min-w-0 flex-1 truncate text-sm font-medium">
                              {item.thread.title}
                            </span>
                            {STATUS_LABEL[item.status] ? (
                              <span className="shrink-0 text-2xs text-muted-foreground">
                                {STATUS_LABEL[item.status]}
                              </span>
                            ) : null}
                            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                              {compactTime(time)}
                            </span>
                          </span>
                          {project ? (
                            <span className="truncate text-2xs text-muted-foreground">
                              {project}
                            </span>
                          ) : null}
                          {lastMessage ? (
                            <span className="line-clamp-2 text-xs text-muted-foreground">
                              {lastMessage}
                            </span>
                          ) : null}
                        </span>
                      </div>
                      <button
                        type="button"
                        aria-label={`Open ${item.thread.title} in Workshop`}
                        onClick={(event) => {
                          event.stopPropagation();
                          openThread(item);
                        }}
                        className="absolute top-1.5 right-2 rounded-sm p-0.5 text-muted-foreground opacity-0 outline-none transition-opacity group-hover/herd-row:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <ExternalLinkIcon className="size-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}

      {props.connected && selected !== null ? (
        <footer className="shrink-0 border-t border-border/60 p-2.5">
          {selected.canReply ? (
            <>
              <div className="flex items-end gap-2">
                <Textarea
                  ref={composerRef}
                  // Threads can arrive after the panel opens; focus the box
                  // as soon as it appears, not only when the panel is shown.
                  autoFocus
                  size="sm"
                  value={draft}
                  rows={2}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    if (notice?.kind === "sent") setNotice(null);
                  }}
                  onKeyDown={handleComposerKeyDown}
                  placeholder={`Reply to ${selected.thread.title}`}
                  aria-label={`Reply to ${selected.thread.title}`}
                  aria-controls={items.length > 0 ? listboxId : undefined}
                  aria-activedescendant={items.length > 0 ? selectedOptionId : undefined}
                  className="min-w-0 flex-1 [&_textarea]:max-h-32 [&_textarea]:resize-none"
                />
                <Button
                  size="icon-sm"
                  aria-label="Send"
                  disabled={sending || draft.trim().length === 0}
                  onClick={() => void send()}
                >
                  {sending ? <Spinner className="size-3.5" /> : <ArrowUpIcon />}
                </Button>
              </div>
              <div className="mt-1.5 flex items-center gap-2 text-2xs text-muted-foreground">
                {notice ? (
                  <span
                    role="status"
                    className={cn(
                      "min-w-0 flex-1 truncate",
                      notice.kind === "error"
                        ? "text-destructive-foreground"
                        : "text-success-foreground",
                    )}
                  >
                    {notice.text}
                  </span>
                ) : (
                  <span className="min-w-0 flex-1 truncate">
                    ↵ send · ⇧↵ new line ·{" "}
                    {typeof navigator !== "undefined" && /mac/i.test(navigator.platform)
                      ? "⌘↵"
                      : "Ctrl+↵"}{" "}
                    open in Workshop
                  </span>
                )}
                <span>esc</span>
              </div>
            </>
          ) : (
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 text-xs text-muted-foreground">
                {selected.status === "approval"
                  ? "Waiting on your approval. Answer it in the thread."
                  : "Waiting on your answer. Reply to it in the thread."}
              </span>
              <Button size="compact" onClick={() => openThread(selected)}>
                Open thread
              </Button>
            </div>
          )}
        </footer>
      ) : null}
    </div>
  );
}
