import {
  MEMORY_CATEGORIES,
  type MemoryCategory,
  type MemoryHubCommitImportCandidate,
  type MemoryHubCommitImportInput,
  type MemoryHubCommitImportResult,
  type MemoryHubPreviewImportInput,
  type MemoryImportFormat,
  type MemoryImportPreview,
} from "@alstead/contracts";
import { CheckSquareIcon, FileUpIcon, SparklesIcon, SquareIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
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
import { Textarea } from "../ui/textarea";

export interface MemoryImportDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPreview: (input: MemoryHubPreviewImportInput) => Promise<MemoryImportPreview>;
  readonly onCommit: (
    input: MemoryHubCommitImportInput,
  ) => Promise<MemoryHubCommitImportResult | void>;
}

interface CandidateDraft {
  readonly selected: boolean;
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly rationale: string;
}

const FORMAT_OPTIONS: ReadonlyArray<{
  readonly format: MemoryImportFormat;
  readonly label: string;
  readonly hint: string;
}> = [
  {
    format: "chatgpt",
    label: "ChatGPT",
    hint: "Upload conversations.json or provide path to your ChatGPT .zip / .json export.",
  },
  {
    format: "claude",
    label: "Claude",
    hint: "Upload Claude's conversations.json export or paste its JSON content.",
  },
  {
    format: "text",
    label: "Paste summary",
    hint: "Paste notes, a bio, or key facts from any past conversations.",
  },
];

export function MemoryImportDialog({
  open,
  onOpenChange,
  onPreview,
  onCommit,
}: MemoryImportDialogProps) {
  const [format, setFormat] = useState<MemoryImportFormat>("chatgpt");
  const [filePath, setFilePath] = useState("");
  const [rawContent, setRawContent] = useState("");
  const [preview, setPreview] = useState<MemoryImportPreview | null>(null);
  const [drafts, setDrafts] = useState<Record<string, CandidateDraft>>({});
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const resetDialog = () => {
    setPreview(null);
    setDrafts({});
    setErrorMessage(null);
  };

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) {
      resetDialog();
    }
    onOpenChange(nextOpen);
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setErrorMessage(null);
    const electronPath = (file as File & { readonly path?: string }).path;
    if (file.name.toLowerCase().endsWith(".zip")) {
      if (electronPath) {
        setFilePath(electronPath);
        setRawContent("");
      } else {
        setErrorMessage(
          "For .zip archives in browser mode, enter the local file path below or select the extracted conversations.json file.",
        );
      }
      return;
    }
    try {
      const text = await file.text();
      setRawContent(text);
      setFilePath("");
    } catch {
      setErrorMessage("Could not read the selected file.");
    }
  };

  const handleRunPreview = async () => {
    setBusy(true);
    setErrorMessage(null);
    try {
      const trimmedPath = filePath.trim();
      const result = await onPreview({
        format,
        ...(trimmedPath.length > 0 ? { filePath: trimmedPath } : { rawContent }),
      });
      const initialDrafts: Record<string, CandidateDraft> = {};
      for (const candidate of result.candidates) {
        initialDrafts[candidate.tempId] = {
          selected: true,
          category: candidate.category,
          title: candidate.title,
          content: candidate.content,
          rationale: candidate.rationale,
        };
      }
      setDrafts(initialDrafts);
      setPreview(result);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "Failed to preview imported conversations.",
      );
    } finally {
      setBusy(false);
    }
  };

  const selectedCandidates: ReadonlyArray<MemoryHubCommitImportCandidate> = preview
    ? preview.candidates.flatMap((candidate) => {
        const draft = drafts[candidate.tempId];
        if (!draft?.selected) return [];
        const trimmedTitle = draft.title.trim();
        if (trimmedTitle.length === 0) return [];
        return [
          {
            tempId: candidate.tempId,
            category: draft.category,
            title: trimmedTitle,
            content: draft.content,
          },
        ];
      })
    : [];

  const handleCommit = async () => {
    if (!preview || selectedCandidates.length === 0) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      await onCommit({
        importId: preview.importId,
        format: preview.format,
        accepted: selectedCandidates,
      });
      resetDialog();
      setFilePath("");
      setRawContent("");
      onOpenChange(false);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to save approved memories.");
    } finally {
      setBusy(false);
    }
  };

  const setAllSelected = (selected: boolean) => {
    setDrafts((current) => {
      const next: Record<string, CandidateDraft> = {};
      for (const [id, draft] of Object.entries(current)) {
        next[id] = { ...draft, selected };
      }
      return next;
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Bring in past conversations</DialogTitle>
          <DialogDescription>
            Extract candidate memories locally from ChatGPT, Claude, or pasted notes, then review
            and approve only what you want saved.
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          {preview === null ? (
            <div className="space-y-4">
              <div
                className="flex flex-wrap gap-2"
                role="tablist"
                aria-label="Import source format"
              >
                {FORMAT_OPTIONS.map((option) => (
                  <Button
                    key={option.format}
                    type="button"
                    size="sm"
                    variant={format === option.format ? "default" : "outline"}
                    onClick={() => {
                      setFormat(option.format);
                      setErrorMessage(null);
                    }}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>

              <p className="text-xs text-muted-foreground">
                {FORMAT_OPTIONS.find((o) => o.format === format)?.hint}
              </p>

              {format !== "text" ? (
                <div className="space-y-3">
                  <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground hover:bg-muted/40">
                    <FileUpIcon className="size-4 text-foreground" />
                    <span>Choose conversations.json or export file…</span>
                    <input
                      type="file"
                      accept=".json,.zip,.txt,.md"
                      className="sr-only"
                      onChange={(e) => void handleFileChange(e)}
                    />
                  </label>
                  <div>
                    <label
                      htmlFor="memory-import-file-path"
                      className="mb-1 block text-xs font-medium text-foreground"
                    >
                      Or enter local file path (for .zip or large .json exports)
                    </label>
                    <Input
                      id="memory-import-file-path"
                      value={filePath}
                      onChange={(e) => setFilePath(e.target.value)}
                      placeholder="/Users/you/Downloads/chatgpt-export.zip"
                    />
                  </div>
                </div>
              ) : null}

              <div>
                <label
                  htmlFor="memory-import-raw-content"
                  className="mb-1 block text-xs font-medium text-foreground"
                >
                  {format === "text" ? "Conversation notes or summary" : "Or paste JSON content"}
                </label>
                <Textarea
                  id="memory-import-raw-content"
                  rows={6}
                  value={rawContent}
                  onChange={(e) => setRawContent(e.target.value)}
                  placeholder={
                    format === "text"
                      ? "I am a TypeScript engineer. I prefer concise bullet points and local-first tools."
                      : "Paste conversations.json payload here…"
                  }
                />
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-3 py-2">
                <div className="flex items-center gap-2 text-xs">
                  <SparklesIcon className="size-3.5 text-primary" />
                  <span>
                    Found <strong>{preview.candidates.length}</strong> candidate{" "}
                    {preview.candidates.length === 1 ? "memory" : "memories"} from{" "}
                    <strong>{preview.conversationCount}</strong>{" "}
                    {preview.conversationCount === 1 ? "conversation" : "conversations"}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setAllSelected(true)}
                  >
                    <CheckSquareIcon className="mr-1 size-3" />
                    Select all
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setAllSelected(false)}
                  >
                    <SquareIcon className="mr-1 size-3" />
                    Deselect all
                  </Button>
                </div>
              </div>

              {preview.candidates.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                  No distinct memory candidates were detected. Try pasting a short summary of your
                  preferences or projects instead.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {preview.candidates.map((candidate) => {
                    const draft = drafts[candidate.tempId];
                    if (!draft) return null;
                    return (
                      <div
                        key={candidate.tempId}
                        className={cn(
                          "rounded-lg border p-3 transition-colors",
                          draft.selected
                            ? "border-border bg-background"
                            : "border-border/50 bg-muted/20 opacity-65",
                        )}
                      >
                        <div className="flex items-start gap-2.5">
                          <input
                            type="checkbox"
                            aria-label={`Approve ${draft.title}`}
                            checked={draft.selected}
                            onChange={(e) =>
                              setDrafts((prev) => ({
                                ...prev,
                                [candidate.tempId]: { ...draft, selected: e.target.checked },
                              }))
                            }
                            className="mt-1 size-4 rounded border-input"
                          />
                          <div className="min-w-0 flex-1 space-y-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Input
                                value={draft.title}
                                aria-label="Candidate title"
                                size="sm"
                                onChange={(e) =>
                                  setDrafts((prev) => ({
                                    ...prev,
                                    [candidate.tempId]: { ...draft, title: e.target.value },
                                  }))
                                }
                                className="flex-1"
                              />
                              <select
                                aria-label="Candidate category"
                                value={draft.category}
                                onChange={(e) =>
                                  setDrafts((prev) => ({
                                    ...prev,
                                    [candidate.tempId]: {
                                      ...draft,
                                      category: e.target.value as MemoryCategory,
                                    },
                                  }))
                                }
                                className="h-7 rounded-md border border-input bg-background px-2 text-xs capitalize"
                              >
                                {MEMORY_CATEGORIES.map((cat) => (
                                  <option key={cat} value={cat}>
                                    {cat}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <Textarea
                              rows={2}
                              size="sm"
                              aria-label="Candidate content"
                              value={draft.content}
                              onChange={(e) =>
                                setDrafts((prev) => ({
                                  ...prev,
                                  [candidate.tempId]: { ...draft, content: e.target.value },
                                }))
                              }
                            />
                            <Badge variant="outline" size="sm">
                              {draft.rationale}
                            </Badge>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {errorMessage ? (
            <p className="mt-3 text-xs text-destructive" role="alert">
              {errorMessage}
            </p>
          ) : null}
        </DialogPanel>

        <DialogFooter>
          {preview === null ? (
            <>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => handleClose(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                disabled={busy || (filePath.trim().length === 0 && rawContent.trim().length === 0)}
                onClick={() => void handleRunPreview()}
              >
                {busy ? "Analyzing…" : "Preview memories"}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => resetDialog()}>
                Back
              </Button>
              <Button
                type="button"
                variant="default"
                disabled={busy || selectedCandidates.length === 0}
                onClick={() => void handleCommit()}
              >
                {busy
                  ? "Saving…"
                  : `Approve ${selectedCandidates.length} ${selectedCandidates.length === 1 ? "memory" : "memories"}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
