import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@alstead/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const DEFAULT_ALSTEAD_URL = "https://alstead.asv-labs.com";

function failureText(result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

/**
 * Settings → Connections → Alstead Board sync. One synced Board: this computer's cards show on
 * the Alstead Online Board and Alstead Online's cards show on this Board. Off until a Board sync
 * key is saved.
 */
export function AlsteadBoardSyncSettings() {
  const environmentId = usePrimaryEnvironmentId();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const sync = useEnvironmentQuery(
    environmentId === null || !canRead
      ? null
      : serverEnvironment.alsteadBoardSyncStatus({ environmentId, input: {} }),
  );
  const configure = useAtomCommand(serverEnvironment.configureAlsteadBoardSync, {
    reportFailure: false,
  });
  const clear = useAtomCommand(serverEnvironment.clearAlsteadBoardSync, { reportFailure: false });
  const [alsteadUrl, setAlsteadUrl] = useState(DEFAULT_ALSTEAD_URL);
  const [computer, setComputer] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const status = sync.data;

  async function save() {
    if (environmentId === null) return;
    setBusy(true);
    setError(null);
    const result = await configure({
      environmentId,
      input: { alsteadUrl: alsteadUrl.trim(), computer: computer.trim(), key: key.trim() },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        setError(failureText(result, "Couldn't save Board sync."));
      return;
    }
    setKey("");
    sync.refresh();
  }

  async function turnOff() {
    if (environmentId === null) return;
    setBusy(true);
    setError(null);
    const result = await clear({ environmentId, input: {} });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(failureText(result, "Couldn't turn Board sync off."));
      return;
    }
    sync.refresh();
  }

  return (
    <SettingsSection title="Alstead Board sync" id="alstead-board-sync">
      {status?.configured ? (
        <>
          <SettingsRow
            title={`Syncing as ${status.computer ?? "this computer"}`}
            description={
              status.lastError ? (
                <span role="alert">{status.lastError}</span>
              ) : status.lastSyncAt ? (
                `With ${status.alsteadUrl}. Last synced ${formatRelativeTimeLabel(new Date(status.lastSyncAt).toISOString())}.`
              ) : (
                `With ${status.alsteadUrl}. Waiting for the first sync.`
              )
            }
            control={
              <Button
                size="compact"
                variant="outline"
                disabled={busy || !canWrite}
                onClick={turnOff}
              >
                Turn off
              </Button>
            }
          />
          <SettingsRow
            title="How it works"
            description="This computer's Board cards show on your Alstead Online Board, and Alstead Online's cards show on this Board. Accept or Send back works from either one."
          />
        </>
      ) : (
        <>
          <SettingsRow
            title="Off"
            description="Turn it on to see this Board and your Alstead Online Board as one. In Alstead Online, open Workshop and create a Board sync key under Sync its Board, then paste it here."
          />
          <SettingsRow
            title="Alstead address"
            control={
              <Input
                aria-label="Alstead address"
                className="w-full min-w-0 @min-[32rem]/settings-row:w-72"
                value={alsteadUrl}
                onChange={(event) => setAlsteadUrl(event.target.value)}
                disabled={busy || !canWrite}
              />
            }
          />
          <SettingsRow
            title="This computer's name"
            description="Shown on the Alstead Online Board next to its cards."
            control={
              <Input
                aria-label="This computer's name"
                className="w-full min-w-0 @min-[32rem]/settings-row:w-72"
                value={computer}
                onChange={(event) => setComputer(event.target.value)}
                placeholder="Workstation"
                maxLength={60}
                disabled={busy || !canWrite}
              />
            }
          />
          <SettingsRow
            title="Board sync key"
            description="Kept on this computer as a secret and never shown again."
            control={
              <Input
                aria-label="Board sync key"
                className="w-full min-w-0 @min-[32rem]/settings-row:w-72"
                type="password"
                value={key}
                onChange={(event) => setKey(event.target.value)}
                autoComplete="off"
                disabled={busy || !canWrite}
              />
            }
          />
          <SettingsRow
            title="Turn on Board sync"
            control={
              <Button
                size="compact"
                disabled={
                  busy || !canWrite || !alsteadUrl.trim() || !computer.trim() || !key.trim()
                }
                onClick={save}
              >
                {busy ? "Connecting…" : "Turn on"}
              </Button>
            }
          />
        </>
      )}
      {error ? (
        <div role="alert">
          <SettingsRow title="That didn't work" description={error} />
        </div>
      ) : null}
    </SettingsSection>
  );
}
