import {
  AuthMcpClientAccess,
  type AuthEnvironmentScope,
  type AuthIssueMcpClientResult,
} from "@alstead/contracts";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  KeyRoundIcon,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { issueServerMcpClientToken } from "~/environments/primary";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { RadioGroup } from "../ui/radio-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  buildCliTokenCommand,
  canGrantMcpAccess,
  EXTERNAL_AGENT_PRESETS,
  EXTERNAL_AGENT_SKILL_FILENAME,
  getExternalAgentPreset,
  getExternalAgentSkillMarkdown,
  isLoopbackMcpUrl,
  type ExternalAgentPresetId,
} from "./ExternalAgentConnectDialog.logic";

const ACCESS_CONFIG: Record<
  AuthMcpClientAccess,
  { readonly label: string; readonly description: string; readonly icon: LucideIcon }
> = {
  "read-only": {
    label: "Read only",
    description: "Read projects and threads. Cannot start, message, or change anything.",
    icon: EyeIcon,
  },
  ...runtimeModeConfig,
};

const TTL_OPTIONS = [
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 365, label: "1 year" },
] as const;

export interface ExternalAgentConnectDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentLabel: string;
  readonly mcpUrl: string;
  readonly canIssueToken: boolean;
  readonly delegatableScopes?: ReadonlyArray<AuthEnvironmentScope>;
}

export function ExternalAgentConnectDialog({
  open,
  onOpenChange,
  environmentLabel,
  mcpUrl,
  canIssueToken,
  delegatableScopes,
}: ExternalAgentConnectDialogProps) {
  const [presetId, setPresetId] = useState<ExternalAgentPresetId>("grokbot");
  const [label, setLabel] = useState("Grokbot");
  const [labelTouched, setLabelTouched] = useState(false);
  const [access, setAccess] = useState<AuthMcpClientAccess>("read-only");
  const [ttlDays, setTtlDays] = useState<number>(90);
  const [isIssuing, setIsIssuing] = useState(false);
  const [issued, setIssued] = useState<AuthIssueMcpClientResult | null>(null);
  const [issueError, setIssueError] = useState<string | null>(null);

  const preset = useMemo(() => getExternalAgentPreset(presetId), [presetId]);
  const loopbackUrl = useMemo(() => isLoopbackMcpUrl(mcpUrl), [mcpUrl]);
  const skillMarkdown = useMemo(() => getExternalAgentSkillMarkdown(), []);

  const handleDownloadSkill = useCallback(() => {
    const blob = new Blob([`${skillMarkdown}\n`], { type: "text/markdown;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = EXTERNAL_AGENT_SKILL_FILENAME;
    try {
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
    } catch (error) {
      link.remove();
      URL.revokeObjectURL(objectUrl);
      throw error;
    }
  }, [skillMarkdown]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setIssued(null);
        setIssueError(null);
        setIsIssuing(false);
        setAccess("read-only");
        setTtlDays(90);
        setPresetId("grokbot");
        setLabel("Grokbot");
        setLabelTouched(false);
      }
      onOpenChange(nextOpen);
    },
    [onOpenChange],
  );

  const selectPreset = useCallback(
    (nextId: ExternalAgentPresetId) => {
      setPresetId(nextId);
      if (!labelTouched) {
        setLabel(getExternalAgentPreset(nextId).defaultClientLabel);
      }
    },
    [labelTouched],
  );

  const { copyToClipboard: copyUrl, isCopied: isUrlCopied } = useCopyToClipboard();
  const { copyToClipboard: copyToken, isCopied: isTokenCopied } = useCopyToClipboard();
  const { copyToClipboard: copySnippet, isCopied: isSnippetCopied } = useCopyToClipboard();
  const { copyToClipboard: copySkill, isCopied: isSkillCopied } = useCopyToClipboard();

  const snippet = useMemo(
    () =>
      preset.buildSnippet({
        mcpUrl,
        access,
      }),
    [access, mcpUrl, preset],
  );

  const cliFallbackCommand = useMemo(
    () => buildCliTokenCommand({ label, access, ttlDays }),
    [access, label, ttlDays],
  );

  const handleIssueToken = useCallback(async () => {
    const trimmedLabel = label.trim() || preset.defaultClientLabel;
    setIsIssuing(true);
    setIssueError(null);
    try {
      const result = await issueServerMcpClientToken({
        label: trimmedLabel,
        access,
        ttlDays,
      });
      setIssued(result);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Scoped MCP token created",
          description: `Issued for ${result.label} (${ACCESS_CONFIG[result.access].label}). Copy it now — it will not be shown again.`,
        }),
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Could not issue an MCP client token.";
      setIssueError(message);
    } finally {
      setIsIssuing(false);
    }
  }, [access, label, preset.defaultClientLabel, ttlDays]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-h-[85dvh] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Connect external agent</DialogTitle>
          <DialogDescription>
            Connect Grokbot, Duet, Dot, Claude Code, Codex, or any MCP agent to{" "}
            <span className="font-medium text-foreground">{environmentLabel}</span>.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-5">
            <div className="space-y-2">
              <div className="text-xs font-medium text-muted-foreground">Agent / Client</div>
              <div
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-label="External agent client"
              >
                {EXTERNAL_AGENT_PRESETS.map((option) => (
                  <Button
                    key={option.id}
                    type="button"
                    size="xs"
                    variant={option.id === presetId ? "default" : "outline"}
                    onClick={() => selectPreset(option.id)}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{preset.transportSummary}</p>
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">Workshop MCP URL</div>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-foreground">
                  {mcpUrl}
                </code>
                <Button type="button" size="xs" variant="outline" onClick={() => copyUrl(mcpUrl)}>
                  {isUrlCopied ? (
                    <CheckIcon className="size-3.5" />
                  ) : (
                    <CopyIcon className="size-3.5" />
                  )}
                  {isUrlCopied ? "Copied" : "Copy"}
                </Button>
              </div>
              {preset.requiresPublicHttps && loopbackUrl ? (
                <Alert variant="warning" className="mt-2">
                  <AlertDescription>
                    <span>
                      This address is local-only (<code>localhost</code>). Cloud-hosted{" "}
                      {preset.label} needs a public HTTPS URL via Alstead Connect, Tailscale Funnel,
                      or Cloudflare Tunnel. Save a <strong>Public HTTPS origin</strong> in the{" "}
                      <strong>External agent systems</strong> panel to enable OAuth 2.1 discovery
                      immediately — no environment variables or restart needed.
                    </span>
                  </AlertDescription>
                </Alert>
              ) : null}
            </div>

            <div className="space-y-3 rounded-lg border border-border/80 bg-muted/20 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-medium text-foreground">
                    Scoped bearer token (optional for OAuth clients)
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Works only on <code>/mcp</code> and can be revoked anytime under Authorized
                    clients.
                  </p>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    className="text-xs font-medium text-muted-foreground"
                    htmlFor="mcp-agent-label"
                  >
                    Agent label
                  </label>
                  <Input
                    id="mcp-agent-label"
                    nativeInput
                    value={label}
                    onChange={(event) => {
                      setLabel(event.currentTarget.value);
                      setLabelTouched(true);
                    }}
                    placeholder={preset.defaultClientLabel}
                    maxLength={100}
                  />
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Token lifetime</div>
                  <div className="flex flex-wrap gap-1.5">
                    {TTL_OPTIONS.map((option) => (
                      <Button
                        key={option.days}
                        type="button"
                        size="xs"
                        variant={ttlDays === option.days ? "default" : "outline"}
                        onClick={() => setTtlDays(option.days)}
                      >
                        {option.label}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-xs font-medium text-muted-foreground">
                  Access ceiling (defaults to Read only)
                </div>
                <RadioGroup
                  value={access}
                  onValueChange={(value) => setAccess(value as AuthMcpClientAccess)}
                >
                  {AuthMcpClientAccess.literals.map((option) => {
                    const config = ACCESS_CONFIG[option];
                    const Icon = config.icon;
                    const allowed = canGrantMcpAccess(delegatableScopes, option);
                    return (
                      <label
                        key={option}
                        className={cn(
                          "flex cursor-pointer items-start gap-2 rounded-md border p-2 text-left transition-colors",
                          access === option
                            ? "border-primary bg-primary/5"
                            : "border-border/70 bg-background hover:bg-muted/30",
                          !allowed && "cursor-not-allowed opacity-50",
                        )}
                      >
                        <RadioPrimitive.Root
                          value={option}
                          disabled={!allowed}
                          className="mt-0.5 size-3.5 shrink-0 rounded-full border border-input data-[checked]:border-primary data-[checked]:bg-primary"
                        />
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-1 text-xs font-medium text-foreground">
                            <Icon className="size-3 shrink-0 text-muted-foreground" />
                            <span>{config.label}</span>
                          </div>
                          <p className="text-2xs leading-snug text-muted-foreground">
                            {config.description}
                          </p>
                        </div>
                      </label>
                    );
                  })}
                </RadioGroup>
              </div>

              {canIssueToken ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    disabled={isIssuing || !canGrantMcpAccess(delegatableScopes, access)}
                    onClick={() => void handleIssueToken()}
                  >
                    <KeyRoundIcon className="size-3.5" />
                    {isIssuing
                      ? "Generating…"
                      : issued
                        ? "Generate replacement token"
                        : "Generate scoped token"}
                  </Button>
                  {issued ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => copyToken(issued.token)}
                    >
                      {isTokenCopied ? (
                        <CheckIcon className="size-3.5" />
                      ) : (
                        <CopyIcon className="size-3.5" />
                      )}
                      {isTokenCopied ? "Token copied" : "Copy token"}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-1">
                  <div className="text-2xs text-muted-foreground">
                    Run on <span className="font-medium text-foreground">{environmentLabel}</span>{" "}
                    to mint a scoped token:
                  </div>
                  <code className="block overflow-x-auto rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-2xs text-foreground">
                    {cliFallbackCommand}
                  </code>
                </div>
              )}

              {issued ? (
                <p className="text-2xs text-muted-foreground">
                  Token ready for{" "}
                  <span className="font-medium text-foreground">{issued.label}</span>. Use{" "}
                  <strong>Copy token</strong> above and store it in <code>WORKSHOP_MCP_TOKEN</code>{" "}
                  or your client’s masked header field — snippets below keep placeholders so secrets
                  stay out of shell history and config files.
                </p>
              ) : null}

              {issueError ? (
                <Alert variant="error">
                  <AlertDescription>{issueError}</AlertDescription>
                </Alert>
              ) : null}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-medium text-foreground">{preset.snippetLabel}</div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => copySnippet(snippet)}
                >
                  {isSnippetCopied ? (
                    <CheckIcon className="size-3.5" />
                  ) : (
                    <CopyIcon className="size-3.5" />
                  )}
                  {isSnippetCopied ? "Copied" : "Copy snippet"}
                </Button>
              </div>
              <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-xs text-foreground">
                <code>{snippet}</code>
              </pre>
              <ol className="list-decimal space-y-1 pl-4 text-xs text-muted-foreground">
                {preset.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </div>

            <div className="space-y-2 border-t border-border/60 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-foreground">
                    Portable agent skill (<code>SKILL.md</code>)
                  </div>
                  <p className="text-2xs text-muted-foreground">
                    Copy into Grokbot, Dot, or Duet instructions, or download and drop into any
                    agent’s skills directory.
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => copySkill(skillMarkdown)}
                  >
                    {isSkillCopied ? (
                      <CheckIcon className="size-3.5" />
                    ) : (
                      <CopyIcon className="size-3.5" />
                    )}
                    {isSkillCopied ? "Copied" : "Copy SKILL.md"}
                  </Button>
                  <Button type="button" size="xs" variant="outline" onClick={handleDownloadSkill}>
                    <DownloadIcon className="size-3.5" />
                    Download SKILL.md
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline">Done</Button>} />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
