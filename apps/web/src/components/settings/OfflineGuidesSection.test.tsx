// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { OfflineGuidesSection, renderOfflineGuideText } from "./OfflineGuidesSection";

describe("OfflineGuidesSection inline code rendering (P1-7c)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders inline backtick spans as <code> elements without literal backticks", async () => {
    await act(async () => {
      root.render(
        <p>{renderOfflineGuideText('Check `git status` and `scope: "changes"` now.')}</p>,
      );
    });

    const codes = Array.from(container.querySelectorAll("code")).map((el) => el.textContent);
    expect(codes).toEqual(["git status", 'scope: "changes"']);
    expect(container.textContent).toBe('Check git status and scope: "changes" now.');
    expect(container.textContent).not.toContain("`");
  });

  it("renders expanded offline guide steps with styled <code> tags and no raw backticks", async () => {
    await act(async () => {
      root.render(<OfflineGuidesSection />);
    });

    const trigger = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Scheduled Tasks & 0-Token Pre-Check Gate Scripts"),
    );
    expect(trigger).toBeDefined();

    await act(async () => {
      trigger?.click();
    });

    const article = trigger?.closest("article");
    const codes = Array.from(article?.querySelectorAll("code") ?? []).map((el) => el.textContent);
    expect(codes).toContain("git status");
    expect(codes).toContain("bash");
    expect(codes).toContain("cmd");
    expect(codes).toContain("terminal:operate");
    expect(article?.textContent).not.toContain("`");
  });
});
