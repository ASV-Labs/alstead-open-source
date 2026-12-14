// @vitest-environment jsdom
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { resolveChatShortcutCommand } from "../keybindings";
import { hasOpenOverlayElement } from "./ChatView";

function escapeEvent() {
  return {
    key: "Escape",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };
}

describe("ChatView Escape overlay guard (P1-7a)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("detects open dialogs, alertdialogs, menus, and popovers while ignoring closed or hidden overlays", () => {
    expect(hasOpenOverlayElement()).toBe(false);

    for (const html of [
      '<div role="dialog">Settings</div>',
      '<div role="alertdialog">Confirm</div>',
      '<div role="menu">Actions</div>',
      '<div data-slot="dialog-popup" data-open="">Dialog</div>',
      '<div data-slot="menu-popup" data-open="">Menu</div>',
      '<div data-slot="popover-popup" data-open="">Popover</div>',
    ]) {
      document.body.innerHTML = html;
      expect(hasOpenOverlayElement(), `expected open overlay for ${html}`).toBe(true);
    }

    // Closed keepMounted popups and hidden wrappers must NOT block Escape.
    for (const html of [
      '<div role="menu" data-closed="">Closed menu</div>',
      '<div data-slot="menu-popup" data-closed="">Closed menu popup</div>',
      '<div data-slot="popover-popup" hidden>Hidden popover</div>',
      '<div hidden><div role="dialog">Inside hidden wrapper</div></div>',
    ]) {
      document.body.innerHTML = html;
      expect(hasOpenOverlayElement(), `expected closed overlay for ${html}`).toBe(false);
    }
  });

  it("does not resolve Escape to thread.stop while a dialog or menu is open during an active turn", () => {
    // Active turn with no overlay -> Escape resolves to thread.stop.
    expect(
      resolveChatShortcutCommand(
        escapeEvent(),
        DEFAULT_RESOLVED_KEYBINDINGS,
        DEFAULT_RESOLVED_KEYBINDINGS,
        {
          context: {
            turnRunning: true,
            editableFocus: false,
            terminalFocus: false,
            modelPickerOpen: false,
            overlayOpen: hasOpenOverlayElement(),
          },
        },
      ),
    ).toBe("thread.stop");

    // Open a dialog behind which a turn is running -> Escape must NOT resolve to thread.stop.
    document.body.innerHTML = '<div data-slot="dialog-popup" role="dialog">Security Scan</div>';
    expect(hasOpenOverlayElement()).toBe(true);
    expect(
      resolveChatShortcutCommand(
        escapeEvent(),
        DEFAULT_RESOLVED_KEYBINDINGS,
        DEFAULT_RESOLVED_KEYBINDINGS,
        {
          context: {
            turnRunning: true,
            editableFocus: false,
            terminalFocus: false,
            modelPickerOpen: false,
            overlayOpen: hasOpenOverlayElement(),
          },
        },
      ),
    ).toBeNull();

    // Open a menu -> Escape must NOT resolve to thread.stop.
    document.body.innerHTML = '<div data-slot="menu-popup" role="menu">Thread menu</div>';
    expect(
      resolveChatShortcutCommand(
        escapeEvent(),
        DEFAULT_RESOLVED_KEYBINDINGS,
        DEFAULT_RESOLVED_KEYBINDINGS,
        {
          context: {
            turnRunning: true,
            editableFocus: false,
            terminalFocus: false,
            modelPickerOpen: false,
            overlayOpen: hasOpenOverlayElement(),
          },
        },
      ),
    ).toBeNull();
  });
});
