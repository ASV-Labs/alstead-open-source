/**
 * webPreferences override applied to every preview `<webview>` element via
 * its `webpreferences="..."` attribute. Single source of truth so all guest
 * surfaces inherit the same security posture.
 *
 * Lives in its own electron-free module so the value is unit-testable
 * without importing `Manager.ts` (which transitively imports
 * `electron` and blows up under vitest).
 *
 * - `contextIsolation=true`: keeps the preload's isolated JS world separate
 *   from untrusted previewed pages so guest scripts cannot tamper with
 *   prototypes or reach `ipcRenderer` in `PickPreload.ts`. Element picking
 *   continues to work via DOM metadata and gracefully falls back when the
 *   React DevTools hook is inaccessible from the isolated world.
 * - `sandbox=true`: keeps the OS-level renderer sandbox enabled so no Node
 *   globals are exposed inside the guest renderer process.
 * - `nodeIntegration=false`: pinned for clarity (the page itself never gets
 *   Node access).
 *
 * Format notes (locked down by `WebviewPreferences.test.ts`):
 * - Whitespace-free. Electron's webpreferences parser splits on `,` and
 *   does not trim, so a leading space would turn a key into an unknown one
 *   and silently drop it.
 * - Values are JS-boolean strings (`true`/`false`) — `yes`/`no` are not
 *   special-cased by the parser; `value="no"` becomes the truthy STRING
 *   `"no"` when assigned to a boolean webPreferences key.
 *
 * Defense in depth: `apps/desktop/src/main.ts` also runs a
 * `will-attach-webview` handler that force-sets `sandbox: true` and
 * `nodeIntegration*: false` on the actual webPreferences object, gated on
 * the preview partition, so even if this string is ever wrong, the
 * security-critical flags can't regress on preview tabs.
 */
export const PREVIEW_WEBVIEW_PREFERENCES =
  "contextIsolation=true,sandbox=true,nodeIntegration=false";
