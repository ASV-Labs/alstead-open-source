import { DownloadIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import {
  dismissDesktopUpdateNotice,
  isDesktopUpdateNoticeDismissed,
} from "../desktopUpdateNoticeDismissal";
import { ensureLocalApi } from "../localApi";
import { useDesktopUpdateState } from "../state/desktopUpdate";
import { downloadLocalUpdate, installLocalUpdate } from "./desktopUpdate.actions";
import {
  getDesktopUpdateInstallConfirmationMessage,
  getDesktopUpdateNoticeDescription,
  getDesktopUpdateNoticeSummary,
  getDesktopUpdateNoticeVersion,
  resolveDesktopUpdateButtonAction,
} from "./desktopUpdate.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

type UpdateNoticeToastId = ReturnType<typeof toastManager.add>;

/**
 * Announces a new Workshop release as soon as the updater finds it, instead of leaving the only
 * signal in the sidebar's update button. "Update" downloads, then asks before restarting; closing
 * the notice silences that version, and the sidebar button still offers it.
 */
export function DesktopUpdateLaunchNotification() {
  const state = useDesktopUpdateState();
  const version = getDesktopUpdateNoticeVersion(state);
  const stateRef = useRef(state);
  const activeRef = useRef<{
    readonly toastId: UpdateNoticeToastId;
    readonly version: string;
  } | null>(null);
  // Shown at most once per version per launch, whatever the user did with it.
  const announcedRef = useRef(new Set<string>());

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    const active = activeRef.current;
    if (active && active.version !== version) {
      toastManager.close(active.toastId);
      activeRef.current = null;
    }
    if (!version || !state || activeRef.current) return;
    if (announcedRef.current.has(version) || isDesktopUpdateNoticeDismissed(version)) return;
    announcedRef.current.add(version);

    const summary = getDesktopUpdateNoticeSummary(state, version);
    const seenItems = new Map<string, number>();
    const keyedSummaryItems = summary.items.map((item) => {
      const count = seenItems.get(item) ?? 0;
      seenItems.set(item, count + 1);
      return { item, key: `${item}:${count}` };
    });
    const description =
      keyedSummaryItems.length > 0 ? (
        <div className="space-y-1">
          <ul className="space-y-0.5 pl-4 text-xs leading-4 text-muted-foreground">
            {keyedSummaryItems.map(({ item, key }) => (
              <li className="list-disc break-words" key={key}>
                {item}
              </li>
            ))}
          </ul>
          {summary.remainingCount > 0 ? (
            <div className="text-xs text-muted-foreground/80">
              {`+${summary.remainingCount} more ${summary.remainingCount === 1 ? "change" : "changes"}`}
            </div>
          ) : null}
        </div>
      ) : (
        getDesktopUpdateNoticeDescription(state, version)
      );

    const toastId = toastManager.add(
      stackedThreadToast({
        type: "info",
        title: `Workshop ${version} is available`,
        description,
        timeout: 0,
        actionProps: {
          children: "Update",
          onClick: () => {
            toastManager.close(toastId);
            activeRef.current = null;
            void updateNow(stateRef.current);
          },
        },
        data: {
          hideCopyButton: true,
          leadingIcon: <DownloadIcon aria-hidden="true" className="size-4 text-success" />,
          onClose: () => {
            dismissDesktopUpdateNotice(version);
            activeRef.current = null;
          },
        },
      }),
    );
    activeRef.current = { toastId, version };
  }, [state, version]);

  useEffect(() => {
    return () => {
      if (activeRef.current) toastManager.close(activeRef.current.toastId);
    };
  }, []);

  return null;
}

async function updateNow(state: ReturnType<typeof useDesktopUpdateState>): Promise<void> {
  const bridge = window.desktopBridge;
  if (!bridge || !state) return;
  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "none") return;
  // The sidebar button shows download progress; failures toast from the helper.
  if (action === "download" && !(await downloadLocalUpdate(bridge, { notifyDownloaded: false }))) {
    return;
  }
  let confirmed = false;
  try {
    confirmed = await ensureLocalApi().dialogs.confirm(
      getDesktopUpdateInstallConfirmationMessage(state),
    );
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Could not confirm update",
        description: error instanceof Error ? error.message : "Update confirmation failed.",
      }),
    );
    return;
  }
  // Declining leaves the downloaded update on the sidebar button for later.
  if (confirmed) await installLocalUpdate(bridge);
}
