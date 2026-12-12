// @vitest-environment jsdom
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PreviewErrorBanner } from "./PreviewErrorBanner";
import type { PreviewErrorEntry } from "./PreviewErrorCollector";

let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

const SAMPLE_ERRORS: ReadonlyArray<PreviewErrorEntry> = [
  {
    id: "err-1",
    timestamp: Date.UTC(2026, 5, 1, 10, 0, 0),
    kind: "console-error",
    message: "Failed with Bearer secret_token_abc123 on http://localhost:5173/api?key=secret_q",
    sourceUrl: "http://localhost:5173/src/api.ts?token=url_leak",
    line: 19,
    column: 4,
    stack:
      "Error: Failed with sk-proj-secretkey99999999\n    at loadData (http://localhost:5173/src/api.ts?k=v:19:4)",
    count: 3,
  },
  {
    id: "err-2",
    timestamp: Date.UTC(2026, 5, 1, 10, 0, 5),
    kind: "runtime",
    message: "TypeError: Cannot read properties of undefined (reading 'title')",
    sourceUrl: "http://localhost:5173/src/Card.tsx",
    line: 42,
    column: 11,
    stack:
      "TypeError: Cannot read properties of undefined\n    at Card (http://localhost:5173/src/Card.tsx:42:11)",
    count: 1,
  },
];

describe("PreviewErrorBanner", () => {
  it("renders nothing when there are no errors", () => {
    const html = renderToStaticMarkup(
      <PreviewErrorBanner
        errors={[]}
        onFixWithAgent={() => undefined}
        onDismiss={() => undefined}
      />,
    );
    expect(html).toBe("");
  });

  it("renders the Alstead Slate alert pill with count, latest snippet, Fix with Agent, and Dismiss", () => {
    const html = renderToStaticMarkup(
      <PreviewErrorBanner
        errors={SAMPLE_ERRORS}
        onFixWithAgent={() => undefined}
        onDismiss={() => undefined}
      />,
    );

    expect(html).toContain("bg-card");
    expect(html).toContain("2 errors");
    expect(html).toContain("(4×)");
    expect(html).toContain("TypeError: Cannot read properties of undefined");
    expect(html).toContain("Fix with Agent");
    expect(html).toContain("Dismiss");
    // Stack trace details are collapsed by default.
    expect(html).not.toContain("data-preview-error-details");
  });

  it("invokes onFixWithAgent and onDismiss on 1-click button presses and toggles stack trace preview", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onFixWithAgent = vi.fn();
    const onDismiss = vi.fn();

    await act(async () => {
      renderer = create(
        <PreviewErrorBanner
          errors={SAMPLE_ERRORS}
          onFixWithAgent={onFixWithAgent}
          onDismiss={onDismiss}
        />,
      );
    });

    const fixButton = renderer!.root.find(
      (node) => node.type === "button" && "data-preview-fix-with-agent" in node.props,
    );
    const dismissButton = renderer!.root.find(
      (node) => node.type === "button" && "data-preview-dismiss-errors" in node.props,
    );
    const toggleButton = renderer!.root.find(
      (node) => node.type === "button" && "data-preview-error-toggle" in node.props,
    );

    expect(toggleButton.props["aria-expanded"]).toBe(false);

    await act(async () => {
      fixButton.props.onClick();
    });
    expect(onFixWithAgent).toHaveBeenCalledTimes(1);
    expect(onFixWithAgent).toHaveBeenCalledWith(SAMPLE_ERRORS);

    await act(async () => {
      dismissButton.props.onClick();
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Expand stack trace details and verify redacted content is shown.
    await act(async () => {
      toggleButton.props.onClick({ nativeEvent: {} });
    });
    expect(toggleButton.props["aria-expanded"]).toBe(true);

    const detailsNode = renderer!.root.find(
      (node) => node.type === "div" && "data-preview-error-details" in node.props,
    );
    const preNodes = detailsNode.findAllByType("pre");
    expect(preNodes).toHaveLength(2);

    const detailsText = JSON.stringify(renderer!.toJSON());
    expect(detailsText).toContain("http://localhost:5173/src/Card.tsx:42:11");
    expect(detailsText).toContain("Bearer [REDACTED]");
    expect(detailsText).toContain("[REDACTED_KEY]");
    expect(detailsText).not.toContain("secret_token_abc123");
    expect(detailsText).not.toContain("secret_q");
    expect(detailsText).not.toContain("url_leak");
    expect(detailsText).not.toContain("sk-proj-secretkey99999999");

    // Collapse back.
    await act(async () => {
      toggleButton.props.onClick({ nativeEvent: {} });
    });
    expect(toggleButton.props["aria-expanded"]).toBe(false);
    expect(
      renderer!.root.findAll(
        (node) => node.type === "div" && "data-preview-error-details" in node.props,
      ),
    ).toHaveLength(0);
  });

  it("disables the Fix with Agent button when fixDisabled is true", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(async () => {
      renderer = create(
        <PreviewErrorBanner
          errors={[SAMPLE_ERRORS[1]!]}
          onFixWithAgent={() => undefined}
          onDismiss={() => undefined}
          fixDisabled
        />,
      );
    });

    const fixButton = renderer!.root.find(
      (node) => node.type === "button" && "data-preview-fix-with-agent" in node.props,
    );
    expect(fixButton.props.disabled).toBe(true);
  });
});
