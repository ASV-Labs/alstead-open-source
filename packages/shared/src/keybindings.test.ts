import type { KeybindingWhenNode } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingRule,
  mergeWithDefaultKeybindings,
} from "./keybindings.ts";

function evaluateWhen(
  node: KeybindingWhenNode | undefined,
  context: Record<string, boolean>,
): boolean {
  if (!node) return true;
  switch (node.type) {
    case "identifier":
      if (node.name === "true") return true;
      if (node.name === "false") return false;
      return Boolean(context[node.name]);
    case "not":
      return !evaluateWhen(node.node, context);
    case "and":
      return evaluateWhen(node.left, context) && evaluateWhen(node.right, context);
    case "or":
      return evaluateWhen(node.left, context) || evaluateWhen(node.right, context);
  }
}

describe("DEFAULT_KEYBINDINGS thread.stop", () => {
  it("binds Escape to thread.stop only when a turn is running outside editable, terminal, picker, and overlay focus", () => {
    const rawRule = DEFAULT_KEYBINDINGS.find((rule) => rule.command === "thread.stop");
    expect(rawRule).toEqual({
      key: "escape",
      command: "thread.stop",
      when: "turnRunning && !editableFocus && !terminalFocus && !modelPickerOpen && !overlayOpen",
    });

    const resolved = DEFAULT_RESOLVED_KEYBINDINGS.find((rule) => rule.command === "thread.stop");
    expect(resolved).toBeDefined();
    expect(resolved?.shortcut).toEqual({
      key: "escape",
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      modKey: false,
    });

    // Active turn with neutral focus triggers thread.stop.
    expect(evaluateWhen(resolved?.whenAst, { turnRunning: true })).toBe(true);

    // Idle turn does not trigger thread.stop.
    expect(evaluateWhen(resolved?.whenAst, { turnRunning: false })).toBe(false);

    // Typing in an editable field, using the terminal, browsing the model picker,
    // or interacting with an open dialog/menu/popover must not trigger thread.stop.
    expect(evaluateWhen(resolved?.whenAst, { turnRunning: true, editableFocus: true })).toBe(false);
    expect(evaluateWhen(resolved?.whenAst, { turnRunning: true, terminalFocus: true })).toBe(false);
    expect(evaluateWhen(resolved?.whenAst, { turnRunning: true, modelPickerOpen: true })).toBe(
      false,
    );
    expect(evaluateWhen(resolved?.whenAst, { turnRunning: true, overlayOpen: true })).toBe(false);
  });

  it("allows custom keybindings to override the default thread.stop shortcut", () => {
    const custom = compileResolvedKeybindingRule({
      key: "mod+escape",
      command: "thread.stop",
    });
    expect(custom).not.toBeNull();
    const merged = mergeWithDefaultKeybindings([custom!]);
    const stopBindings = merged.filter((rule) => rule.command === "thread.stop");
    expect(stopBindings).toEqual([custom]);
  });
});
