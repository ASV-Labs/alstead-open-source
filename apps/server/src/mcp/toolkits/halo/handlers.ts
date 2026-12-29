/**
 * Provider-agnostic HALO MCP tool handlers.
 *
 * Every handler goes through `McpToolAccess` (`readsAsCaller` / `actsAsCaller`)
 * and requires the calling thread to hold the `"halo"` capability (only issued
 * when the user explicitly armed HALO).
 */
import { HaloError } from "@alstead/contracts";
import * as Effect from "effect/Effect";

import * as HaloService from "../../../halo/HaloService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import {
  HaloScreenshotToolkit,
  HaloStandardToolkit,
  HaloToolkit,
  HaloZoomToolkit,
} from "./tools.ts";

const requireHaloAccess = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined || scope.client !== undefined) {
    return yield* Effect.fail(
      new HaloError({
        code: "disarmed",
        message: "HALO desktop control is only available to live Workshop thread sessions.",
      }),
    );
  }
  if (!scope.capabilities.has("halo")) {
    return yield* Effect.fail(
      new HaloError({
        code: "permission_denied",
        message: "This thread credential does not hold the HALO desktop control capability.",
      }),
    );
  }
  const { caller } = yield* loadCaller();
  if (caller === undefined || caller.interactionMode === "plan") {
    return yield* Effect.fail(
      new HaloError({
        code: "permission_denied",
        message: "HALO desktop control is not available in plan mode.",
      }),
    );
  }
  const halo = yield* HaloService.HaloService;
  const state = yield* halo.getState;
  if (!state.armed) {
    return yield* Effect.fail(
      new HaloError({
        code: "disarmed",
        message:
          "HALO desktop control is disarmed for this session. Ask the user to arm HALO from the sidebar HALO icon.",
      }),
    );
  }
  const profile = scope.toolProfile ?? "full";
  if (!halo.isArmedForProfile(profile)) {
    return yield* Effect.fail(
      new HaloError({
        code: "disarmed",
        message:
          "HALO desktop control is not enabled for the lean tool profile. Ask the user to enable 'Include in lean profile' in HALO settings.",
      }),
    );
  }
  return scope as McpInvocationContext.McpThreadInvocationScope;
});

const contextFromScope = (scope: McpInvocationContext.McpThreadInvocationScope) => ({
  threadId: scope.thread.threadId,
});

const handlers = {
  halo_screenshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.screenshot(input, contextFromScope(scope));
    }),
  ),
  halo_zoom: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.zoom(input, contextFromScope(scope));
    }),
  ),
  halo_list_windows: McpToolAccess.readsAsCaller((_input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.listWindows(contextFromScope(scope));
    }),
  ),
  halo_frontmost: McpToolAccess.readsAsCaller((_input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.frontmost(contextFromScope(scope));
    }),
  ),
  halo_find_element: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.findElement(input, contextFromScope(scope));
    }),
  ),
  halo_locate: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.locate(input, contextFromScope(scope));
    }),
  ),
  halo_element_at: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.elementAt(input, contextFromScope(scope));
    }),
  ),
  halo_focused_text: McpToolAccess.readsAsCaller((_input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.focusedText(contextFromScope(scope));
    }),
  ),
  halo_cursor: McpToolAccess.readsAsCaller((_input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.cursor(contextFromScope(scope));
    }),
  ),
  halo_ax_tree: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.axTree(input, contextFromScope(scope));
    }),
  ),
  halo_click: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.click(input, contextFromScope(scope));
    }),
  ),
  halo_click_element: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.clickElement(input, contextFromScope(scope));
    }),
  ),
  halo_click_target: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.clickTarget(input, contextFromScope(scope));
    }),
  ),
  halo_drag: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.drag(input, contextFromScope(scope));
    }),
  ),
  halo_scroll: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.scroll(input, contextFromScope(scope));
    }),
  ),
  halo_type: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.type(input, contextFromScope(scope));
    }),
  ),
  halo_key: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.key(input, contextFromScope(scope));
    }),
  ),
  halo_app: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.app(input, contextFromScope(scope));
    }),
  ),
  halo_browser_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.browserRead(input, contextFromScope(scope));
    }),
  ),
  halo_browser_find: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.browserFind(input, contextFromScope(scope));
    }),
  ),
  halo_browser_click: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.browserClick(input, contextFromScope(scope));
    }),
  ),
  halo_browser_tabs: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.browserTabs(input, contextFromScope(scope));
    }),
  ),
  halo_annotate: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.annotate(input, contextFromScope(scope));
    }),
  ),
  halo_run_steps: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireHaloAccess;
      const halo = yield* HaloService.HaloService;
      return yield* halo.runSteps(input, contextFromScope(scope));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HaloToolkit.tools>;

const { halo_screenshot, halo_zoom, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(HaloStandardToolkit, standardHandlers, {
  threadCapability: "halo",
});

export const layerScreenshot = McpToolAccess.toLayer(
  HaloScreenshotToolkit,
  { halo_screenshot },
  { threadCapability: "halo" },
);

export const layerZoom = McpToolAccess.toLayer(
  HaloZoomToolkit,
  { halo_zoom },
  { threadCapability: "halo" },
);
