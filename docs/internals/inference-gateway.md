# Inference gateway

Provider instances linked to a registered inference server reach it through
[`InferenceGateway`](../../apps/server/src/inference/InferenceGateway.ts) at
`/inference/<server>/v1`, never directly. These constraints span the gateway, the credential
registry, adapters and the request log; keep them when changing any of them.

## The key stays on the server

- A harness holds only a gateway credential, minted with its MCP credential
  ([`McpSessionRegistry`](../../apps/server/src/mcp/McpSessionRegistry.ts)), borrowed for
  discovery and text generation, or held by an instance for a harness process its threads share.
  It reaches the harness through the process environment (`ALSTEAD_GATEWAY_TOKEN`), never argv or a
  settings file. MCP refuses gateway credentials and the gateway refuses MCP ones.
- The gateway adds the server's stored key only to the registered address. Redirects are refused,
  not followed. Only the protocol headers on its allowlist cross; cookies and the caller's token
  never do.
- The `/inference/` route is untraced, and nothing that holds a pinned server config (it includes
  the key) is logged, traced, recorded or put on a snapshot. Probes follow the same rules
  ([`InferenceServerRegistry`](../../apps/server/src/inference/InferenceServerRegistry.ts)).

## What is recorded

One row per generation request in `inference_requests`, written by
[`InferenceRequests`](../../apps/server/src/persistence/InferenceRequests.ts): server, model,
thread, run, parent run, purpose, outcome and, for a reply the watchdog stopped, why, queue wait,
time to first token, decode time and token counts, plus a 16-character hash of the static prefix (system text and tools). Never prompt or
response text, in the table, in logs or in spans. Rows are pruned after 30 days.

## Settling and cancellation

A request's admission slot and upstream fetch live in one lease scope. The first terminal writer
settles it: the stream completing, a failure, a refusal, the client leaving at any stage, or the
credential being revoked. Settling records the request once and closes the lease, which frees the
slot and aborts the upstream request. Revocation happens when the thread's session stops and when
the server shuts down, so a stopped thread or a restart never leaves the model server generating.
A request a shared harness sends with its instance credential and the gateway attributes to a
thread also stops when that thread's own credential is revoked. An instance credential has no idle
expiry: it lives until its process's scope closes, because that process cannot be handed a new
one. A client that closes right after the protocol's final event still counts as completed.

## Runaway replies

The [watchdog](../../apps/server/src/inference/InferenceWatchdog.ts) sees only streamed replies
from registered model servers; cloud providers never pass through the gateway. It reads the
deltas the usage meter already parses and keeps a bounded tail per channel, never the reply.
Tool-call arguments are exempt from loop detection because a generated file can legitimately
repeat. Silence is measured in generated deltas, not bytes, so a server that buffers a whole tool
call and sends it at the end looks idle while it generates.

A stop ends the stream with the protocol's own error event rather than closing it, because a
harness takes a cleanly closed stream as a finished reply. Harnesses retry an errored stream, so
the same request body from the same thread is refused for a minute; the user's next message
differs and goes through. That refusal lives in memory only. The thread notice is in memory too,
and after a restart it comes from the request log, which keeps the reason on the stopped request's
row: the notice stands while that row is the thread's latest stopped or completed request, so a
later completion clears it as the in-memory rule would.

`watchdog.enabled: false` on a server opts out. Like every server setting it is pinned in the
credential, so it reaches a thread at its next session.

## Pinned routes and fallback

A credential pins its server's settings when it is issued. Editing, relinking or disabling a
server changes only sessions that start afterwards.

A configured fallback server takes a request only when the primary is down: the registry does not
report it ready, or connecting to it failed before any request bytes were sent
([`InferenceRouting`](../../apps/server/src/inference/InferenceRouting.ts)). A busy primary queues;
the fallback is never overflow, because moving a thread off its server loses that server's prompt
cache. The gateway only ever routes to registered model servers: a linked instance whose
server is down never moves to a cloud provider through it.

## Image support

A model's `capabilities.image` is optional, and only `supported: false` withholds images: a model
nobody has checked and whose server says nothing still receives them. A check's verdict outranks
what the server reported. Verdicts are keyed by the server's address and the model id, not by the
registered server, and kept in `inference-image-checks.json` in the server's cache directory: they
survive a restart, and a server registered under a new address starts unchecked. The check is a real
request, so it goes through the same `InferenceAdmission` layer as gateway traffic: it can't push a
server past its concurrency limit, and it is the one path that sends a request outside the gateway,
so it only ever posts under the server's registered base path
([`InferenceImageChecks`](../../apps/server/src/inference/InferenceImageChecks.ts)).

## Adapters

Each harness asks [`InferenceGatewayAccess`](../../apps/server/src/inference/InferenceGatewayAccess.ts)
for the protocol it speaks, and adds the managed server as `t3-<server>` when that server is ready
as the session or process starts, or, while it is down, when its fallback is ready. The provider
then keeps the linked server's name and credential but lists the fallback's models, so routing
sends its requests to the fallback until the server is back, and a status change re-runs
discovery.

- Pi registers it through its Workshop extension (chat completions).
- OpenCode gets it in its `OPENCODE_CONFIG_CONTENT` overlay (chat completions). A server process
  shared by an instance's threads holds an instance credential, and the OpenCode 2 adapter maps
  the session id OpenCode sends with each model request (`x-opencode-session-id`) to its thread,
  so the gateway attributes, queues and logs it per thread. The gateway trusts that header only
  for an instance credential and only within its instance. Because that credential pins the
  server's settings for the life of the process, a change to them (`routeKey`'s pinned part, which
  carries a hash of the key, never the key) retires the shared process: new sessions start a fresh
  one, and the old one keeps its sessions and exits, revoking its credential, when the last of
  them ends. A change only to what the gateway offers, such as the server going down or listing
  other models, restarts the process only once it is idle, so a flapping server never multiplies
  processes.
- Codex gets `-c` overrides for a Responses provider (experimental). Codex sends MCP tools as a
  Responses `namespace` tool, which function-only servers reject, so the gateway flattens them to
  `<namespace>__<name>` functions on the way up and restores the namespace on returned calls
  ([`responsesNamespaceTools`](../../apps/server/src/inference/responsesNamespaceTools.ts)).

A linked instance whose server is unusable runs on its own configuration, except when it still
counts as local and the harness's own configuration is a cloud sign-in: then it waits (Codex).
