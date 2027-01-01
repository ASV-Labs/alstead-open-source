// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics preferSchemaOverJson:off
/**
 * Client for the resident `alstead-halo-hands` macOS Swift helper.
 *
 * Communicates over newline-delimited JSON on stdin/stdout. One resident process
 * per role avoids osascript cold starts; if the child exits unexpectedly, the next
 * request respawns it cleanly and surfaces the failure as a typed error.
 *
 * Security: child processes are spawned with a strictly minimal allowlisted
 * environment (ZERO API keys, tokens, or Workshop secrets).
 *
 * @module halo/NativeHandsProcess
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { HaloRect } from "@alstead/contracts";

export type NativeErrorCode =
  | "bad_request"
  | "permission_denied"
  | "capture_failed"
  | "not_found"
  | "internal"
  | "unavailable"
  | "timeout"
  | "cancelled"
  | "busy"
  | "focus_moved";

export interface NativeError {
  readonly code: NativeErrorCode;
  readonly message: string;
}

export class NativeRequestError extends Error {
  readonly detail: NativeError;

  constructor(detail: NativeError) {
    super(`${detail.code}: ${detail.message}`);
    this.name = "NativeRequestError";
    this.detail = detail;
  }
}

/**
 * The `type` op's cancel reasons: client stop (SIGURG), user physical input (`busy`),
 * or focus moving to another app/window/non-text element (`focus_moved`).
 */
export type TypeCancelReason = "stop" | "busy" | "focus_moved";

/**
 * `user_idle`: milliseconds since the session's last key press, click, scroll, pointer
 * move, and since the last foreign (non-helper) physical input.
 */
export interface UserIdle {
  readonly keyMs: number;
  readonly clickMs: number;
  readonly scrollMs: number;
  readonly moveMs: number;
  readonly foreignMs: number;
}

/** Sentinel returned by `user_idle` when no input of that kind has been observed. */
export const USER_IDLE_NONE_MS = 1e12;

export function handsBusyPrefix(userName = "the user"): string {
  return `${userName} used the keyboard/mouse`;
}

const HELPER_BUSY_HEAD = /^the user used the keyboard\/mouse\b/i;

export function isHandsBusyMessage(message: string): boolean {
  return /^(?:busy:\s*)?[^\n]{1,80}? used the keyboard\/mouse\b/i.test(message);
}

export function nameBusyMessage(message: string, userName = "the user"): string {
  return HELPER_BUSY_HEAD.test(message)
    ? message.replace(HELPER_BUSY_HEAD, handsBusyPrefix(userName))
    : message;
}

/**
 * Strict allowlist of environment variables passed to `alstead-halo-hands`.
 * Never forwards API keys, Workshop tokens, or arbitrary process environment entries
 * because a resident process's environ is readable via `ps -E`.
 */
export const ALLOWED_HANDS_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "TMPDIR",
  "LANG",
  "ALSTEAD_HALO_DEBUG",
  "ALSTEAD_HALO_PNG",
  // Windows runtime essentials for COM / UI Automation / GDI (no API keys or tokens).
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "ProgramFiles",
  "PROGRAMFILES",
] as const;

export function scrubHandsEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_HANDS_ENV_KEYS) {
    const val = base[key];
    if (typeof val === "string") {
      env[key] = val;
    }
  }
  return env;
}

/**
 * Resolve the path to the `alstead-halo-hands` native helper binary in priority order:
 * 1. `process.env.ALSTEAD_HALO_HANDS_BIN`
 * 2. Packaged Electron resources: `<resourcesPath>/halo-hands/alstead-halo-hands[.exe]`
 * 3. Dev monorepo build output: `<repoRoot>/native/halo-hands/build/alstead-halo-hands[.exe]`
 */
export function resolveHaloHandsBinaryPath(
  opts: {
    readonly env?: NodeJS.ProcessEnv;
    readonly resourcesPath?: string | undefined;
    readonly startDir?: string | undefined;
    readonly platform?: NodeJS.Platform | undefined;
  } = {},
): string {
  const env = opts.env ?? process.env;
  const fromEnv = env["ALSTEAD_HALO_HANDS_BIN"]?.trim();
  if (fromEnv) return fromEnv;

  // oxlint-disable-next-line t3code/no-global-process-runtime -- injectable via opts.platform; falls back to host OS outside Effect runtime.
  const platform = opts.platform ?? process.platform;
  const binaryName = platform === "win32" ? "alstead-halo-hands.exe" : "alstead-halo-hands";

  const resourcesPath =
    opts.resourcesPath ??
    (process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath;
  if (resourcesPath && resourcesPath.trim().length > 0) {
    const packaged = NodePath.join(resourcesPath, "halo-hands", binaryName);
    if (NodeFS.existsSync(packaged)) return packaged;
  }

  const startDir = opts.startDir ?? NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const asarMatch = /^(.*?)[\\/]app\.asar(?:\.unpacked)?(?:[\\/]|$)/.exec(startDir);
  if (asarMatch?.[1]) {
    const asarSibling = NodePath.join(asarMatch[1], "halo-hands", binaryName);
    if (NodeFS.existsSync(asarSibling)) return asarSibling;
  }

  let dir = startDir;
  let fallback = NodePath.resolve(dir, `native/halo-hands/build/${binaryName}`);
  for (let i = 0; i < 8; i++) {
    const candidate = NodePath.join(dir, "native", "halo-hands", "build", binaryName);
    if (NodeFS.existsSync(candidate)) return candidate;
    const nativeDir = NodePath.join(dir, "native", "halo-hands");
    if (NodeFS.existsSync(nativeDir)) {
      fallback = candidate;
    }
    const parent = NodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}

export interface HelperPermissions {
  readonly accessibility: boolean;
  readonly screenRecording: boolean;
  readonly inputMonitoring: boolean;
  readonly fullDiskAccess: boolean;
}

export type HelloPermissions = Pick<HelperPermissions, "accessibility" | "screenRecording"> &
  Partial<HelperPermissions>;

export function parseHelperPermissions(raw: unknown): HelloPermissions {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const out: {
    accessibility: boolean;
    screenRecording: boolean;
    inputMonitoring?: boolean;
    fullDiskAccess?: boolean;
  } = {
    accessibility: o["accessibility"] === true,
    screenRecording: o["screenRecording"] === true,
  };
  if (typeof o["inputMonitoring"] === "boolean") out.inputMonitoring = o["inputMonitoring"];
  if (typeof o["fullDiskAccess"] === "boolean") out.fullDiskAccess = o["fullDiskAccess"];
  return out;
}

export function completeHelperPermissions(p: HelloPermissions): HelperPermissions {
  return {
    accessibility: p.accessibility,
    screenRecording: p.screenRecording,
    inputMonitoring: p.inputMonitoring === true,
    fullDiskAccess: p.fullDiskAccess === true,
  };
}

export interface DisplayInfo {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly scale: number;
  readonly main: boolean;
}

export interface ScreenshotResult {
  readonly displayId: number;
  readonly pngBase64: string;
  readonly width: number;
  readonly height: number;
  readonly points: HaloRect;
  readonly scale: number;
  readonly frameId?: number;
  readonly config?: string;
}

export interface FrontmostWindowInfo {
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly windowId: number;
}

export interface FrontmostWindowInfo {
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly windowId: number;
  readonly isPrivate?: boolean;
}

export interface FrontmostInfo {
  readonly app: string;
  readonly bundleId?: string;
  readonly pid: number;
  readonly window: FrontmostWindowInfo | null;
  readonly locked?: boolean;
  readonly isPrivate?: boolean;
}

export interface TypeResult {
  readonly characters: number;
  readonly total?: number;
  readonly events: number;
  readonly via: "ax" | "keystrokes" | "paste";
  readonly attempts: number;
  readonly verified?: boolean;
  readonly field?: string;
  readonly cancelled?: boolean;
  readonly reason?: TypeCancelReason;
}

export interface WindowInfo {
  readonly windowId: number;
  readonly pid: number;
  readonly app: string;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly layer: number;
  readonly isPrivate?: boolean;
}

export interface FocusedText {
  readonly role: string;
  readonly subrole?: string;
  readonly title?: string;
  readonly value?: string;
  readonly selectedText?: string;
  readonly secure: boolean;
  readonly app?: string;
  readonly frame?: HaloRect | null;
  readonly config?: string;
  readonly locked?: boolean;
}

export interface ElementInfo {
  readonly role?: string | undefined;
  readonly subrole?: string | undefined;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly value?: string | undefined;
  readonly frame?: HaloRect | null | undefined;
  readonly app?: string | undefined;
  readonly config?: string | undefined;
  readonly locked?: boolean | undefined;
}

export interface AxNodeInfo {
  readonly i: number;
  readonly depth: number;
  readonly role: string;
  readonly subrole?: string;
  readonly title?: string;
  readonly description?: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly x?: number;
  readonly y?: number;
  readonly w?: number;
  readonly h?: number;
  readonly pressable?: boolean;
}

export interface FoundElement extends AxNodeInfo {
  readonly app: string;
  readonly score: number;
  readonly label: string;
  readonly center?: { readonly x: number; readonly y: number };
}

export interface FindElementResult {
  readonly app: string;
  readonly window: string;
  readonly found: boolean;
  readonly unique: boolean;
  readonly candidates: number;
  readonly tier: "exact" | "fuzzy" | "none";
  readonly element?: FoundElement;
  readonly others?: readonly FoundElement[];
  readonly cached: boolean;
  readonly treeMs: number;
  readonly nodes: number;
  readonly truncated: boolean;
  readonly ms: number;
}

export interface AxTreeResult {
  readonly app: string;
  readonly pid: number;
  readonly window: string;
  readonly count: number;
  readonly cached: boolean;
  readonly ageMs: number;
  readonly treeMs: number;
  readonly truncated: boolean;
  readonly nodes?: readonly AxNodeInfo[];
}

export interface BrowserTab {
  readonly index: number;
  readonly title: string;
  readonly url: string;
  readonly active: boolean;
}

export interface BrowserUrlResult {
  readonly app?: string;
  readonly url?: string;
  readonly title?: string;
}

/**
 * Minimal abstraction consumed by `HandsPool`, `FocusLease`, and `HaloService`.
 * Pure in-memory fakes implement this interface in tests.
 */
export interface NativeHands {
  request<T = unknown>(
    op: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  readonly ready: boolean;
}

/** Out-of-band signal to stop an in-flight `type` op at the next grapheme cluster. */
export const TYPE_CANCEL_SIGNAL: NodeJS.Signals = "SIGURG";

/** Ops that capture via ScreenCaptureKit. Routed to a single process so `replayd` never livelocks. */
export const CAPTURE_OPS: ReadonlySet<string> = new Set(["screenshot", "zoom"]);

/** Bounded newline-delimited chunk splitter for helper stdout. */
export class LineSplitter {
  private buf = "";
  private readonly maxBytes: number;

  constructor(maxBytes = 64 * 1024 * 1024) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer | string): string[] {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.buf += text;
    if (this.buf.length > this.maxBytes) {
      this.buf = "";
      throw new Error(`helper response exceeded ${this.maxBytes} bytes without newline`);
    }
    const lines: string[] = [];
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl === -1) break;
      const line = this.buf.slice(0, nl).replace(/\r$/, "");
      this.buf = this.buf.slice(nl + 1);
      if (line.length > 0) lines.push(line);
    }
    return lines;
  }
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly op: string;
}

export interface NativeHandsProcessOptions {
  readonly binPath?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly spawnImpl?: typeof NodeChildProcess.spawn | undefined;
  readonly assumeAvailable?: boolean | undefined;
  readonly probeImpl?: (() => Promise<HelloPermissions>) | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly userName?: (() => string) | undefined;
  /** Redirect `CAPTURE_OPS` to another `NativeHands` instance (e.g., `HandsPool.focus`). */
  readonly captures?: NativeHands | undefined;
  /** Maximum buffered stdout bytes without newline before failing and recycling the helper. */
  readonly maxLineBytes?: number | undefined;
  /** Grace window (ms) after SIGURG before escalating a hung `type` op to child recycle (default 500). */
  readonly typeCancelGraceMs?: number | undefined;
}

export class NativeHandsProcess extends NodeEvents.EventEmitter implements NativeHands {
  readonly binPath: string;
  private readonly opts: NativeHandsProcessOptions;
  private child: NodeChildProcess.ChildProcess | undefined;
  private stoppedChild: NodeChildProcess.ChildProcess | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private seq = 0;
  private cancelEpoch = 0;
  private readonly unackedTypeCancelIds = new Set<string>();
  private typeCancelGraceTimer: NodeJS.Timeout | undefined;
  private splitter = new LineSplitter();
  private starting: Promise<void> | undefined;
  private rejectStarting: ((err: Error) => void) | undefined;

  constructor(opts: NativeHandsProcessOptions = {}) {
    super();
    this.opts = opts;
    this.binPath = opts.binPath ?? resolveHaloHandsBinaryPath({ env: opts.env ?? process.env });
  }

  get ready(): boolean {
    return this.child !== undefined && this.child.exitCode === null;
  }

  get available(): boolean {
    return this.opts.assumeAvailable === true || NodeFS.existsSync(this.binPath);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private ensure(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      if (!this.available) {
        reject(
          new NativeRequestError({
            code: "unavailable",
            message: `HALO native helper not built at ${this.binPath}`,
          }),
        );
        return;
      }
      let settled = false;
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        this.rejectStarting = undefined;
        resolve();
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        this.rejectStarting = undefined;
        reject(err);
      };
      this.rejectStarting = settleReject;

      const spawnFn = this.opts.spawnImpl ?? NodeChildProcess.spawn;
      const child = spawnFn(this.binPath, [], {
        stdio: ["pipe", "pipe", "pipe"],
        env: scrubHandsEnv(this.opts.env ?? process.env),
      });
      this.child = child;
      this.splitter = new LineSplitter(this.opts.maxLineBytes);

      // Prevent unhandled EPIPE error events if the helper exits mid-write.
      child.stdin?.on?.("error", () => {});

      child.stdout?.on("data", (chunk: Buffer) => {
        if (this.child !== child) return;
        let lines: string[];
        try {
          lines = this.splitter.push(chunk);
        } catch (err) {
          const message = err instanceof Error ? err.message : "helper stdout overflow";
          this.recycleChild(message, child, "internal");
          return;
        }
        for (const line of lines) this.onLine(line);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        this.emit("stderr", chunk.toString("utf8").trim());
      });

      child.on("error", (err) => {
        if (this.child === child) {
          this.child = undefined;
        }
        this.failAll({ code: "unavailable", message: err.message });
        settleReject(new NativeRequestError({ code: "unavailable", message: err.message }));
      });

      child.on("exit", (code, signal) => {
        const message = `HALO helper exited (${code ?? signal ?? "unknown"})`;
        if (this.stoppedChild === child) {
          this.stoppedChild = undefined;
        }
        if (this.child === child) {
          this.child = undefined;
          this.failAll({
            code: "unavailable",
            message,
          });
        }
        settleReject(new NativeRequestError({ code: "unavailable", message }));
        this.emit("exit", code, signal);
      });

      child.once("spawn", () => settleResolve());
    }).finally(() => {
      this.starting = undefined;
      this.rejectStarting = undefined;
    });
    return this.starting;
  }

  private failAll(error: NativeError): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new NativeRequestError(error));
      this.pending.delete(id);
    }
  }

  private clearTypeCancelGrace(): void {
    this.unackedTypeCancelIds.clear();
    if (this.typeCancelGraceTimer !== undefined) {
      clearTimeout(this.typeCancelGraceTimer);
      this.typeCancelGraceTimer = undefined;
    }
  }

  /**
   * Detach and forcefully terminate a wedged, overflowing, or emergency-stopped child helper
   * so any in-flight hardware action halts immediately and the next request spawns a clean process.
   */
  private recycleChild(
    reason: string,
    targetChild?: NodeChildProcess.ChildProcess,
    errorCode: NativeErrorCode = "unavailable",
  ): void {
    const child = targetChild ?? this.child;
    if (!child || this.child !== child) return;
    this.clearTypeCancelGrace();
    this.child = undefined;
    this.stoppedChild = child;
    this.failAll({ code: errorCode, message: reason });
    try {
      child.stdin?.end();
      child.kill("SIGKILL");
    } catch {
      // Child may already have exited.
    }
  }

  /**
   * Immediately fails every in-flight request with `cancelled` and increments `cancelEpoch`
   * so any concurrent `ensure()` startup aborts before writing stdin.
   * Sends `SIGURG` when only a `type` op is active (with bounded grace escalation to recycle
   * if the helper ignores SIGURG), and forcefully terminates/recycles the child helper whenever
   * any non-`type` op (`drag`, `key`, `hold_key`, `click`, `browser_js`, etc.) is actively in flight.
   */
  cancelPending(reason = "stopped"): number {
    this.cancelEpoch += 1;
    const count = this.pending.size;
    const entries = [...this.pending.entries()];
    const typeIds = entries.filter(([, p]) => p.op === "type").map(([id]) => id);
    const hasTyping = typeIds.length > 0;
    const hasNonType = entries.some(([, p]) => p.op !== "type");
    const activeChild = this.child;
    this.failAll({ code: "cancelled", message: reason });
    if (hasNonType) {
      if (hasTyping) this.signalTypeCancel();
      this.recycleChild(reason, activeChild, "cancelled");
    } else if (hasTyping && activeChild) {
      this.signalTypeCancel();
      for (const id of typeIds) this.unackedTypeCancelIds.add(id);
      if (this.typeCancelGraceTimer !== undefined) {
        clearTimeout(this.typeCancelGraceTimer);
      }
      const graceMs = this.opts.typeCancelGraceMs ?? 500;
      this.typeCancelGraceTimer = setTimeout(() => {
        this.typeCancelGraceTimer = undefined;
        if (this.unackedTypeCancelIds.size > 0 && this.child === activeChild) {
          this.recycleChild(
            "type op did not stop within SIGURG grace window",
            activeChild,
            "cancelled",
          );
        }
      }, graceMs);
    }
    return count;
  }

  private signalTypeCancel(): void {
    const pid = this.child?.pid;
    if (typeof pid !== "number" || pid <= 0 || !this.ready) return;
    try {
      process.kill(pid, TYPE_CANCEL_SIGNAL);
    } catch {
      // Child may already have exited.
    }
  }

  private onLine(line: string): void {
    let msg: {
      id?: unknown;
      ok?: unknown;
      result?: unknown;
      error?: { code?: unknown; message?: unknown };
    };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    const id = typeof msg.id === "string" ? msg.id : undefined;
    if (!id) return;
    if (this.unackedTypeCancelIds.delete(id) && this.unackedTypeCancelIds.size === 0) {
      this.clearTypeCancelGrace();
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);

    if (msg.ok === true) {
      pending.resolve(msg.result ?? {});
      return;
    }
    const code = String(msg.error?.code ?? "internal") as NativeErrorCode;
    const raw = String(msg.error?.message ?? "unknown helper error");
    const message =
      code === "busy" ? nameBusyMessage(raw, this.opts.userName?.() || "the user") : raw;
    pending.reject(new NativeRequestError({ code, message }));
  }

  async request<T = unknown>(
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const captures = this.opts.captures;
    if (captures && captures !== this && CAPTURE_OPS.has(op)) {
      return this.forwardCapture<T>(captures, op, params, timeoutMs);
    }
    const epoch = this.cancelEpoch;
    await this.ensure();
    if (this.cancelEpoch !== epoch) {
      throw new NativeRequestError({
        code: "cancelled",
        message: `${op} was cancelled during helper startup`,
      });
    }
    const child = this.child;
    if (!child?.stdin) {
      throw new NativeRequestError({
        code: "unavailable",
        message: "HALO helper is not running",
      });
    }
    const id = `r${++this.seq}`;
    const effectiveTimeout = timeoutMs ?? this.opts.defaultTimeoutMs ?? 8_000;
    const line = `${JSON.stringify({ ...params, id, op })}\n`;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(
          new NativeRequestError({
            code: "timeout",
            message: `${op} did not answer within ${effectiveTimeout}ms`,
          }),
        );
        // Recycle the wedged serial helper so a hung AppleEvent or replayd stall
        // never permanently blocks subsequent requests.
        this.recycleChild(`HALO helper recycled after ${op} timed out`, child, "unavailable");
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        op,
      });

      child.stdin?.write(line, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new NativeRequestError({ code: "unavailable", message: err.message }));
        }
      });
    });
  }

  private async forwardCapture<T>(
    to: NativeHands,
    op: string,
    params: Record<string, unknown>,
    timeoutMs: number | undefined,
  ): Promise<T> {
    try {
      return await to.request<T>(op, params, timeoutMs);
    } catch (e) {
      if (!(e instanceof NativeRequestError) || e.detail.code !== "timeout") throw e;
      throw new NativeRequestError({
        code: "capture_failed",
        message: `${e.detail.message}. Capture was queued on the acting helper.`,
      });
    }
  }

  async hello(): Promise<{
    readonly version: string;
    readonly pid: number;
    readonly permissions: HelloPermissions;
  }> {
    const raw = await this.request<{ version: string; pid: number; permissions?: unknown }>(
      "hello",
      {},
      3_000,
    );
    return {
      version: raw.version,
      pid: raw.pid,
      permissions: parseHelperPermissions(raw.permissions),
    };
  }

  /**
   * Spawn a fresh one-shot `alstead-halo-hands --permissions` process with scrubbed env
   * so macOS TCC changes (especially Screen Recording) are read live.
   */
  probePermissionsFresh(timeoutMs = 3_000): Promise<HelperPermissions> {
    if (this.opts.probeImpl) {
      return this.opts.probeImpl().then(completeHelperPermissions);
    }
    return new Promise((resolve, reject) => {
      if (!NodeFS.existsSync(this.binPath)) {
        reject(
          new NativeRequestError({
            code: "unavailable",
            message: `HALO native helper not built at ${this.binPath}`,
          }),
        );
        return;
      }
      NodeChildProcess.execFile(
        this.binPath,
        ["--permissions"],
        {
          timeout: timeoutMs,
          encoding: "utf8",
          env: scrubHandsEnv(this.opts.env ?? process.env),
        },
        (err, stdout) => {
          if (err) {
            reject(new NativeRequestError({ code: "unavailable", message: err.message }));
            return;
          }
          try {
            const parsed = JSON.parse(stdout.trim()) as unknown;
            resolve(completeHelperPermissions(parseHelperPermissions(parsed)));
          } catch (parseErr) {
            reject(
              new NativeRequestError({
                code: "internal",
                message: `bad --permissions output: ${(parseErr as Error).message}`,
              }),
            );
          }
        },
      );
    });
  }

  async restart(): Promise<void> {
    this.stop();
    await this.ensure();
  }

  stop(): void {
    this.cancelEpoch += 1;
    this.clearTypeCancelGrace();
    const child = this.child;
    this.child = undefined;
    this.stoppedChild = child;
    this.failAll({ code: "unavailable", message: "HALO helper stopped" });
    this.rejectStarting?.(
      new NativeRequestError({ code: "unavailable", message: "HALO helper stopped" }),
    );
    try {
      child?.stdin?.end();
      child?.kill();
    } catch {
      // Already exited.
    }
  }
}
