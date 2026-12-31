import {
  AuthSettingsWriteScope,
  type AuthCheckMcpReachabilityResult,
  type AuthEnvironmentScope,
  type EnvironmentId,
} from "@alstead/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import { BotIcon, CheckIcon, CopyIcon, GlobeIcon, PlugIcon } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";

import { checkServerMcpReachability, type ServerClientSessionRecord } from "~/environments/primary";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatExpiresInLabel, formatRelativeTimeLabel } from "~/timestampFormat";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ExternalAgentConnectDialog } from "./ExternalAgentConnectDialog";
import {
  DEFAULT_MCP_EXEMPT_PATHS,
  externalAgentAccessBadgeVariant,
  filterExternalAgentSessions,
  formatExternalAgentAccessLabel,
  formatReachabilityRequestError,
  resolveEffectiveExternalAgentEndpoint,
  resolveReachabilityTestOrigin,
  validateExternalAgentPublicOriginInput,
} from "./ExternalAgentSystemsSection.logic";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsSection, useRelativeTimeTick } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

export interface ExternalAgentSessionItem {
  readonly sessionId: ServerClientSessionRecord["sessionId"];
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly label: string | null;
  readonly connected: boolean;
  readonly lastConnectedAt: string | null;
  readonly expiresAt: string;
}

export interface ExternalAgentSystemsSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly advertisedHttpsBaseUrl: string | null;
  readonly fallbackBaseUrl: string | null;
  readonly clientSessions: ReadonlyArray<ExternalAgentSessionItem>;
  readonly revokingClientSessionId: string | null;
  readonly onRevokeClientSession: (sessionId: ServerClientSessionRecord["sessionId"]) => void;
  readonly canReadAccess: boolean;
  readonly canWriteAccess: boolean;
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope> | null;
}

export function ExternalAgentSystemsSection({
  environmentId,
  environmentLabel,
  advertisedHttpsBaseUrl,
  fallbackBaseUrl,
  clientSessions,
  revokingClientSessionId,
  onRevokeClientSession,
  canReadAccess,
  canWriteAccess,
  delegatableScopes,
}: ExternalAgentSystemsSectionProps) {
  const savedPublicOrigin = useEnvironmentSettings(
    environmentId,
    (settings) => settings.externalAgentPublicOrigin,
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "external agent public origin",
    reportFailure: false,
  });

  const [connectDialogOpen, setConnectDialogOpen] = useState(false);
  const [draftOrigin, setDraftOrigin] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isSavingOrigin, setIsSavingOrigin] = useState(false);
  const [isTestingReachability, setIsTestingReachability] = useState(false);
  const [reachabilityResult, setReachabilityResult] =
    useState<AuthCheckMcpReachabilityResult | null>(null);
  const [reachabilityError, setReachabilityError] = useState<string | null>(null);
  const reachabilityRequestIdRef = useRef(0);

  const nowMs = useRelativeTimeTick(30_000);
  const { copyToClipboard: copyMcpUrl, isCopied: isMcpUrlCopied } = useCopyToClipboard();

  const inputValue = draftOrigin ?? savedPublicOrigin ?? "";

  const effectiveEndpoint = useMemo(
    () =>
      resolveEffectiveExternalAgentEndpoint({
        savedPublicOrigin,
        advertisedHttpsBaseUrl,
        fallbackBaseUrl,
      }),
    [advertisedHttpsBaseUrl, fallbackBaseUrl, savedPublicOrigin],
  );

  const reachabilityTestOrigin = useMemo(
    () =>
      resolveReachabilityTestOrigin({
        draftOrigin,
        savedPublicOrigin,
        advertisedHttpsOrigin: advertisedHttpsBaseUrl,
      }),
    [advertisedHttpsBaseUrl, draftOrigin, savedPublicOrigin],
  );

  const externalAgentSessions = useMemo(
    () => filterExternalAgentSessions(clientSessions),
    [clientSessions],
  );

  const draftValidation = useMemo(
    () => validateExternalAgentPublicOriginInput(inputValue),
    [inputValue],
  );

  const isDirty = draftOrigin !== null && draftOrigin.trim() !== (savedPublicOrigin ?? "");

  const persistPublicOrigin = useCallback(
    async (nextOrigin: string | null) => {
      if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
        setSaveError("This connection lacks permission to update server settings.");
        return;
      }
      reachabilityRequestIdRef.current += 1;
      setIsTestingReachability(false);
      setReachabilityResult(null);
      setReachabilityError(null);
      setIsSavingOrigin(true);
      setSaveError(null);
      setValidationError(null);
      const result = await updateServerSettings({
        environmentId,
        input: {
          patch: {
            externalAgentPublicOrigin: nextOrigin,
          },
        },
      });
      setIsSavingOrigin(false);
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const cause = squashAtomCommandFailure(result);
        setSaveError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : "Could not save public HTTPS origin.",
        );
        return;
      }
      reachabilityRequestIdRef.current += 1;
      setDraftOrigin(null);
      setIsTestingReachability(false);
      setReachabilityResult(null);
      setReachabilityError(null);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: nextOrigin ? "Public HTTPS origin saved" : "Public HTTPS origin cleared",
          description: nextOrigin
            ? `OAuth 2.1 discovery is now active for ${nextOrigin}.`
            : "External agent links now use this computer's default address.",
        }),
      );
    },
    [environmentId, updateServerSettings],
  );

  const handleSaveOrigin = useCallback(() => {
    if (!draftValidation.valid) {
      setValidationError(draftValidation.error);
      return;
    }
    void persistPublicOrigin(draftValidation.normalized);
  }, [draftValidation, persistPublicOrigin]);

  const handleClearOrigin = useCallback(() => {
    void persistPublicOrigin(null);
  }, [persistPublicOrigin]);

  const handleTestReachability = useCallback(async () => {
    if (!reachabilityTestOrigin || !canReadAccess) return;
    const reqId = ++reachabilityRequestIdRef.current;
    setIsTestingReachability(true);
    setReachabilityError(null);
    setReachabilityResult(null);
    try {
      const result = await checkServerMcpReachability(reachabilityTestOrigin);
      if (reachabilityRequestIdRef.current !== reqId) return;
      setReachabilityResult(result);
    } catch (error) {
      if (reachabilityRequestIdRef.current !== reqId) return;
      setReachabilityError(formatReachabilityRequestError(error));
    } finally {
      if (reachabilityRequestIdRef.current === reqId) {
        setIsTestingReachability(false);
      }
    }
  }, [canReadAccess, reachabilityTestOrigin]);

  const sourceBadgeLabel =
    effectiveEndpoint.source === "saved-origin"
      ? "Public origin"
      : effectiveEndpoint.source === "advertised-https"
        ? "HTTPS route"
        : "Local only";

  const sourceBadgeVariant =
    effectiveEndpoint.source === "local" ? ("secondary" as const) : ("success" as const);

  const exemptPaths =
    reachabilityResult?.exemptPaths && reachabilityResult.exemptPaths.length > 0
      ? reachabilityResult.exemptPaths
      : DEFAULT_MCP_EXEMPT_PATHS;

  return (
    <>
      <SettingsSection
        {...searchableSetting("external-agent-systems")}
        icon={<BotIcon aria-hidden className="size-4" />}
        headerAction={
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setConnectDialogOpen(true)}
          >
            <PlugIcon aria-hidden className="size-3.5" />
            Connect agent…
          </Button>
        }
      >
        {/* Row 1: Effective MCP URL, Public HTTPS origin, and Reachability check */}
        <div className="space-y-3.5 px-3 py-3.5 sm:px-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-foreground">Workshop MCP URL</span>
                <Badge size="sm" variant={sourceBadgeVariant}>
                  {sourceBadgeLabel}
                </Badge>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => copyMcpUrl(effectiveEndpoint.mcpUrl)}
              >
                {isMcpUrlCopied ? (
                  <CheckIcon className="size-3.5" />
                ) : (
                  <CopyIcon className="size-3.5" />
                )}
                {isMcpUrlCopied ? "Copied" : "Copy"}
              </Button>
            </div>
            <code className="block truncate rounded-md border border-border/70 bg-muted/35 px-2.5 py-1.5 font-mono text-xs text-foreground">
              {effectiveEndpoint.mcpUrl}
            </code>
          </div>

          <div className="space-y-2 border-t border-border/50 pt-3">
            <div className="space-y-0.5">
              <label
                htmlFor="external-agent-public-origin"
                className="text-sm font-medium text-foreground"
              >
                Public HTTPS origin
              </label>
              <p className="text-xs text-muted-foreground">
                For cloud agents like Grokbot, Dot, Duet, and ChatGPT. Saving a custom HTTPS origin
                enables OAuth 2.1 discovery immediately with zero environment variables and zero
                restart.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="external-agent-public-origin"
                nativeInput
                className="min-w-[15rem] flex-1"
                value={inputValue}
                disabled={!canWriteSettings || isSavingOrigin}
                placeholder="https://workshop.yourdomain.com"
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  reachabilityRequestIdRef.current += 1;
                  setDraftOrigin(event.currentTarget.value);
                  setValidationError(null);
                  setSaveError(null);
                  setIsTestingReachability(false);
                  setReachabilityResult(null);
                  setReachabilityError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && canWriteSettings && isDirty && !isSavingOrigin) {
                    event.preventDefault();
                    handleSaveOrigin();
                  }
                }}
              />
              <Button
                type="button"
                size="xs"
                disabled={!canWriteSettings || isSavingOrigin || !isDirty || !draftValidation.valid}
                onClick={handleSaveOrigin}
              >
                {isSavingOrigin ? "Saving…" : "Save"}
              </Button>
              {savedPublicOrigin ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canWriteSettings || isSavingOrigin}
                  onClick={handleClearOrigin}
                >
                  Clear
                </Button>
              ) : null}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={
                  !canReadAccess || reachabilityTestOrigin === null || isTestingReachability
                }
                onClick={() => void handleTestReachability()}
              >
                {isTestingReachability ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <GlobeIcon className="size-3.5" />
                )}
                {isTestingReachability ? "Testing…" : "Test reachability"}
              </Button>
            </div>

            {!canWriteSettings ? (
              <p className="text-2xs text-muted-foreground">
                This connection needs <code>settings:write</code> permission to save or clear the
                public HTTPS origin.
              </p>
            ) : null}

            {validationError ? (
              <Alert variant="error">
                <AlertDescription>{validationError}</AlertDescription>
              </Alert>
            ) : !draftValidation.valid && isDirty ? (
              <Alert variant="error">
                <AlertDescription>{draftValidation.error}</AlertDescription>
              </Alert>
            ) : null}

            {saveError ? (
              <Alert variant="error">
                <AlertDescription>{saveError}</AlertDescription>
              </Alert>
            ) : null}

            {reachabilityError ? (
              <Alert variant="error">
                <AlertDescription>{reachabilityError}</AlertDescription>
              </Alert>
            ) : null}

            {reachabilityResult ? (
              reachabilityResult.status === "ready" ? (
                <Alert variant="success">
                  <AlertDescription>
                    Reachable by cloud agents — RFC 9728 OAuth metadata verified.
                  </AlertDescription>
                </Alert>
              ) : reachabilityResult.status === "blocked-by-proxy" ? (
                <Alert variant="warning">
                  <AlertDescription>
                    <span>{reachabilityResult.detail}</span>
                    <span>
                      Exempt these paths from SSO / Cloudflare Access:{" "}
                      {exemptPaths.map((path, index) => (
                        <span key={path}>
                          {index > 0 ? ", " : null}
                          <code>{path}</code>
                        </span>
                      ))}
                    </span>
                  </AlertDescription>
                </Alert>
              ) : (
                <Alert variant="error">
                  <AlertDescription>{reachabilityResult.detail}</AlertDescription>
                </Alert>
              )
            ) : null}
          </div>
        </div>

        {/* Row 2: Connected external agents (subject === "mcp-client") */}
        <div className="divide-y divide-border/50">
          <div className="flex items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-foreground">Connected external agents</span>
              {canReadAccess && externalAgentSessions.length > 0 ? (
                <Badge size="sm" variant="secondary">
                  {externalAgentSessions.length}
                </Badge>
              ) : null}
            </div>
          </div>

          {!canReadAccess ? (
            <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
              This connection cannot view connected external agents.
            </p>
          ) : externalAgentSessions.length === 0 ? (
            <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
              No external agents connected yet. Connect Grokbot, Dot, Duet, Claude Code, or Codex.
            </p>
          ) : (
            externalAgentSessions.map((clientSession) => {
              const accessLabel = formatExternalAgentAccessLabel(clientSession.scopes);
              const badgeVariant = externalAgentAccessBadgeVariant(accessLabel);
              const agentName = clientSession.label?.trim() || "External agent";
              const activityLabel = clientSession.connected
                ? "Active now"
                : clientSession.lastConnectedAt
                  ? `Last active ${formatRelativeTimeLabel(clientSession.lastConnectedAt, nowMs)}`
                  : "Not connected yet";
              const expiresLabel = formatExpiresInLabel(clientSession.expiresAt, nowMs);

              return (
                <div key={clientSession.sessionId} className={ITEM_ROW_CLASSNAME}>
                  <div className={ITEM_ROW_INNER_CLASSNAME}>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex min-h-5 flex-wrap items-center gap-1.5">
                        <ConnectionStatusDot
                          tooltipText={activityLabel}
                          dotClassName={
                            clientSession.connected ? "bg-success" : "bg-muted-foreground/35"
                          }
                          pingClassName={
                            clientSession.connected ? "bg-success/60 duration-2000" : null
                          }
                        />
                        <span className="truncate text-sm font-medium text-foreground">
                          {agentName}
                        </span>
                        <Badge size="sm" variant={badgeVariant}>
                          {accessLabel}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {activityLabel}
                        {expiresLabel ? (
                          <>
                            <span aria-hidden> · </span>
                            {expiresLabel}
                          </>
                        ) : null}
                      </p>
                    </div>
                    <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive-outline"
                        disabled={
                          !canWriteAccess || revokingClientSessionId === clientSession.sessionId
                        }
                        onClick={() => void onRevokeClientSession(clientSession.sessionId)}
                      >
                        {revokingClientSessionId === clientSession.sessionId
                          ? "Revoking…"
                          : "Revoke"}
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </SettingsSection>

      <ExternalAgentConnectDialog
        open={connectDialogOpen}
        onOpenChange={setConnectDialogOpen}
        environmentLabel={environmentLabel}
        mcpUrl={effectiveEndpoint.mcpUrl}
        canIssueToken={canWriteAccess}
        {...(delegatableScopes !== null ? { delegatableScopes } : {})}
      />
    </>
  );
}
