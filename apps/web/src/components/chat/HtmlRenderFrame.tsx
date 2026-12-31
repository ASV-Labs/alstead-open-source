import type { AppVerificationReport, EnvironmentId } from "@alstead/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  htmlRenderEditModeToggleMessage,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  readHtmlRenderTextChangedMessage,
  type HtmlRenderReference,
} from "@alstead/shared/htmlRender";
import { AlertTriangleIcon, CheckCircle2Icon, InfoIcon, Maximize2Icon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import type { ChatFileAttachment } from "~/types";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { observeResize } from "~/lib/observeResize";

// A frame may load its URL a little after mounting.
const MIN_URL_LIFE_MS = 5 * 60_000;

export function formatVerificationBadgeLabel(report: AppVerificationReport): string {
  if (report.status === "passed") {
    return "Tested in browser · 0 errors";
  }
  if (report.status === "unverified_browser_not_installed") {
    return "Browser unverified";
  }
  const errorCount = report.consoleErrorCount + report.runtimeErrorCount;
  return `${errorCount} browser ${errorCount === 1 ? "error" : "errors"}`;
}

/**
 * An agent's HTML render inline in the thread: the page itself on the thread's
 * own background, at the server's measured height for this width until the
 * page reports its own. Loading and failure hold the same box so nothing below
 * it moves.
 */
export function HtmlRenderFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly htmlRender: HtmlRenderReference;
  readonly onOpen: (attachment: ChatFileAttachment) => void;
  readonly editMode?: boolean;
  readonly onTextChanged?: (patch: { readonly textPath: string; readonly newText: string }) => void;
}) {
  const { attachmentId, title, verification } = props.htmlRender;
  // The frame takes the page's measured height at its own width, read before
  // first paint so the reserved box is already the right size.
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  }, []);
  // Client fonts can wrap a page taller than the server measured it; a frame
  // left short would scroll inside the thread and take the reader's scroll.
  const [contentHeight, setContentHeight] = useState<number>();
  const height = htmlRenderFrameHeight(props.htmlRender, width, contentHeight);
  const fileName = htmlRenderFileName(title);
  const resource = useMemo(
    () => ({
      _tag: "attachment" as const,
      attachmentId,
      fileName,
      mimeType: "text/html",
      disposition: "inline" as const,
    }),
    [attachmentId, fileName],
  );
  // A cached URL with life left is reused, so the browser's cache serves the
  // page again; one near expiry is minted afresh, since a frame cannot report a
  // failed load. The page keeps its first URL for its lifetime.
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const assetUrl = useAssetUrlState(src === null ? props.environmentId : null, resource);
  const cachedUrl = assetUrl._tag === "Success" ? assetUrl.url : null;
  const cachedExpiresAt = assetUrl._tag === "Success" ? assetUrl.expiresAt : 0;
  const cacheFailed = assetUrl._tag === "Failure";
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  // At most one mint per mount: expiry is server time and the check uses the
  // client clock, so a skewed clock must not mint again on every update.
  const minting = useRef(false);
  useEffect(() => {
    if (src !== null || minting.current) return;
    if (cacheFailed) {
      // oxlint-disable-next-line react/set-state-in-effect -- Mirrors the cached URL's failure.
      setFailed(true);
      return;
    }
    if (cachedUrl === null) return;
    if (cachedExpiresAt - Date.now() > MIN_URL_LIFE_MS) {
      setSrc(cachedUrl);
      return;
    }
    minting.current = true;
    void refresh().then(
      (url) => (url === null ? setFailed(true) : setSrc(url)),
      () => setFailed(true),
    );
  }, [cacheFailed, cachedExpiresAt, cachedUrl, refresh, src]);

  const editModeEnabled = props.editMode === true;
  useEffect(() => {
    if (src === null) return;
    const frame = boxRef.current?.querySelector("iframe");
    if (!frame) return;
    const postToggle = () => {
      frame.contentWindow?.postMessage(htmlRenderEditModeToggleMessage(editModeEnabled), "*");
    };
    postToggle();
    frame.addEventListener("load", postToggle);
    return () => {
      frame.removeEventListener("load", postToggle);
    };
  }, [editModeEnabled, src]);

  const { onTextChanged } = props;
  useEffect(() => {
    if (!onTextChanged) return;
    const handleMessage = (event: MessageEvent) => {
      const frame = boxRef.current?.querySelector("iframe");
      if (!frame || event.source !== frame.contentWindow) return;
      const patch = readHtmlRenderTextChangedMessage(event.data);
      if (patch !== undefined) {
        onTextChanged(patch);
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onTextChanged]);

  return (
    <div ref={boxRef} className="group/html-render relative" style={{ height }}>
      {src !== null ? (
        <>
          <HtmlRenderDocument
            src={src}
            title={title}
            className="block size-full"
            onContentHeight={setContentHeight}
          />
          {verification ? (
            <div className="pointer-events-none absolute start-2 top-2 z-10">
              <Badge
                size="sm"
                variant={
                  verification.status === "passed"
                    ? "success"
                    : verification.status === "failed"
                      ? "error"
                      : "outline"
                }
                className="pointer-events-auto"
                data-verification-status={verification.status}
              >
                {verification.status === "passed" ? (
                  <CheckCircle2Icon className="size-3" />
                ) : verification.status === "failed" ? (
                  <AlertTriangleIcon className="size-3" />
                ) : (
                  <InfoIcon className="size-3" />
                )}
                {formatVerificationBadgeLabel(verification)}
              </Badge>
            </div>
          ) : null}
          <div className="absolute end-2 top-2 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    aria-label="Open in panel"
                    size="icon-xs"
                    variant="glass"
                    onClick={() =>
                      props.onOpen({
                        type: "file",
                        id: attachmentId,
                        name: fileName,
                        mimeType: "text/html",
                        // Unknown here; the preview leaves it out.
                        sizeBytes: 0,
                        htmlRender: true,
                      })
                    }
                  />
                }
              >
                <Maximize2Icon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="left">Open in panel</TooltipPopup>
            </Tooltip>
          </div>
        </>
      ) : failed ? (
        <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
          Unable to load {title}
        </p>
      ) : null}
    </div>
  );
}
