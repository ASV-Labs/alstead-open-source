import type { AlsteadBoardCard, EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useEffect, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const STATUS_LABEL: Record<AlsteadBoardCard["status"], string> = {
  today: "Today",
  doing: "Doing",
  waiting_you: "Waiting on you",
  waiting_agent: "Waiting on a hand-off",
  done: "Done",
};

/**
 * The Alstead Online half of the one synced Board: its cards, read from the last Board sync.
 * Accept or Send back here goes to Alstead Online, where those cards live.
 */
export function AlsteadOnlineCards({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const sync = useEnvironmentQuery(
    serverEnvironment.alsteadBoardSyncStatus({ environmentId, input: {} }),
  );
  const decide = useAtomCommand(serverEnvironment.decideAlsteadBoardCard, { reportFailure: false });
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The server syncs every 30 seconds; read its latest copy on the same beat while this is open.
  const refresh = sync.refresh;
  useEffect(() => {
    const id = setInterval(refresh, 30_000);
    return () => clearInterval(id);
  }, [refresh]);

  const status = sync.data;
  if (!status?.configured) return null;

  async function answer(cardId: string, decision: "accept" | "send_back") {
    setBusy(true);
    setError(null);
    const result = await decide({
      environmentId,
      input: { cardId, decision, ...(decision === "send_back" ? { note: note.trim() } : {}) },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(failure instanceof Error ? failure.message : "That didn't go through.");
      }
      return;
    }
    setNoteFor(null);
    setNote("");
    refresh();
  }

  const cards = status.alsteadCards;
  return (
    <section
      aria-label="Alstead Online cards"
      className="flex flex-col gap-2 rounded-xl bg-muted/40 p-2.5 backdrop-blur-sm"
    >
      <h2 className="flex items-center justify-between px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        Alstead Online
        <span>{cards.length}</span>
      </h2>
      {status.lastError ? (
        <p className="px-1 text-xs text-destructive-foreground">{status.lastError}</p>
      ) : null}
      {error ? <p className="px-1 text-xs text-destructive-foreground">{error}</p> : null}
      {cards.length === 0 ? (
        <p className="px-1 text-xs text-muted-foreground">No cards on Alstead Online.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {cards.map((card) => {
            const inReview = card.status === "waiting_you" && card.waitReason === "review";
            return (
              <li key={card.id} className="rounded-lg bg-background/70 p-2.5 text-sm">
                <p className="font-medium">{card.title}</p>
                <p className="text-xs text-muted-foreground">
                  {STATUS_LABEL[card.status]}
                  {card.agentName ? ` · ${card.agentName}` : ""} · Done when: {card.doneWhen}
                </p>
                {inReview ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Button
                      size="compact"
                      disabled={busy}
                      onClick={() => answer(card.id, "accept")}
                    >
                      Accept
                    </Button>
                    {noteFor === card.id ? (
                      <>
                        <Input
                          value={note}
                          onChange={(event) => setNote(event.target.value)}
                          placeholder="What should change?"
                          maxLength={500}
                          aria-label="What should change?"
                        />
                        <Button
                          size="compact"
                          variant="outline"
                          disabled={busy || !note.trim()}
                          onClick={() => answer(card.id, "send_back")}
                        >
                          Send back
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="compact"
                        variant="outline"
                        disabled={busy}
                        onClick={() => {
                          setNoteFor(card.id);
                          setNote("");
                        }}
                      >
                        Send back
                      </Button>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
