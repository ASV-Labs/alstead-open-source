/**
 * Dual-process helper pool (`focus` + `background`) and split router (`SplitHands`).
 *
 * `focus` runs acting ops (events, app activation, pasteboard, browser JS) AND all
 * ScreenCaptureKit captures (`screenshot`, `zoom`) so two helpers from the same binary
 * never livelock `replayd`. `background` runs read-only AX/window/cursor probes so
 * safety checks and observations never stall behind a long `type` or `open_app`.
 *
 * @module halo/HandsPool
 */
import {
  NativeHandsProcess,
  type NativeHands,
  type NativeHandsProcessOptions,
} from "./NativeHandsProcess.ts";

export interface HandsPoolOptions extends NativeHandsProcessOptions {
  /** Per-helper overrides for the background reader process. */
  readonly background?: Partial<NativeHandsProcessOptions> | undefined;
}

export class HandsPool {
  readonly focus: NativeHandsProcess;
  readonly background: NativeHandsProcess;

  constructor(opts: HandsPoolOptions = {}) {
    const { background, ...shared } = opts;
    this.focus = new NativeHandsProcess(shared);
    // Single ScreenCaptureKit capturer: background capture ops forward to `focus`.
    this.background = new NativeHandsProcess({
      ...shared,
      ...background,
      captures: this.focus,
    });
  }

  get all(): readonly [NativeHandsProcess, NativeHandsProcess] {
    return [this.focus, this.background];
  }

  get binPath(): string {
    return this.focus.binPath;
  }

  get ready(): boolean {
    return this.focus.ready;
  }

  get anyReady(): boolean {
    return this.focus.ready || this.background.ready;
  }

  get available(): boolean {
    return this.focus.available;
  }

  get pendingCount(): number {
    return this.focus.pendingCount + this.background.pendingCount;
  }

  cancelAll(reason = "stopped"): number {
    return this.focus.cancelPending(reason) + this.background.cancelPending(reason);
  }

  async restartAll(): Promise<void> {
    const results = await Promise.allSettled(this.all.map((h) => h.restart()));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) {
      throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
    }
  }

  stop(): void {
    for (const h of this.all) h.stop();
  }
}

export type HandsRoute = "focus" | "background";

const ACTING_OPS: ReadonlySet<string> = new Set([
  "click",
  "move",
  "drag",
  "scroll",
  "type",
  "key",
  "hold_key",
  "mouse_down",
  "mouse_up",
  "open_app",
  "focus_app",
  "browser_js",
  "browser_navigate",
  "wait",
]);

/**
 * Pure observation ops routed to `background` so they never wait behind acting ops.
 * `screenshot`, `zoom`, and `user_idle` remain on `focus`: captures must serialize on
 * one process and `user_idle` subtracts only the posting helper's own synthetic events.
 */
export const READ_OPS: ReadonlySet<string> = new Set([
  "cursor",
  "frontmost",
  "windows",
  "focused_text",
  "element_at",
  "find_element",
  "ax_tree",
  "browser_url",
  "browser_tabs",
  "displays",
]);

export function defaultRoute(op: string): HandsRoute {
  return READ_OPS.has(op) ? "background" : "focus";
}

export interface HandsPair {
  readonly focus: NativeHands;
  readonly background: NativeHands;
}

export class SplitHands implements NativeHands {
  private readonly pair: HandsPair;
  private readonly routes: ReadonlyMap<string, HandsRoute>;

  constructor(pair: HandsPair, routes: Partial<Record<string, HandsRoute>> = {}) {
    this.pair = pair;
    this.routes = new Map(
      Object.entries(routes).filter(
        (entry): entry is [string, HandsRoute] => entry[1] === "focus" || entry[1] === "background",
      ),
    );
  }

  get focus(): NativeHands {
    return this.pair.focus;
  }

  get background(): NativeHands {
    return this.pair.background;
  }

  get ready(): boolean {
    return this.pair.focus.ready;
  }

  routeOf(op: string): HandsRoute {
    return this.routes.get(op) ?? defaultRoute(op);
  }

  request<T = unknown>(
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const helper = this.routeOf(op) === "background" ? this.pair.background : this.pair.focus;
    return helper.request<T>(op, params, timeoutMs);
  }

  cancelAll(reason = "stopped"): number {
    let total = 0;
    for (const h of [this.pair.focus, this.pair.background]) {
      const cancel = (h as Partial<Pick<NativeHandsProcess, "cancelPending">>).cancelPending;
      if (typeof cancel === "function") total += cancel.call(h, reason);
    }
    return total;
  }

  async restartAll(): Promise<void> {
    const results = await Promise.allSettled(
      [this.pair.focus, this.pair.background].map(async (h) => {
        const restart = (h as Partial<Pick<NativeHandsProcess, "restart">>).restart;
        if (typeof restart === "function") await restart.call(h);
      }),
    );
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) {
      throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
    }
  }

  stop(): void {
    for (const h of [this.pair.focus, this.pair.background]) {
      const stop = (h as Partial<Pick<NativeHandsProcess, "stop">>).stop;
      if (typeof stop === "function") stop.call(h);
    }
  }
}
