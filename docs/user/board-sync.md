# Board sync with Alstead Online

Board sync makes this computer's local Workshop Board and your Alstead Online Board (`/board`) one Board over Bridge 4: Workshop syncs via JSON-RPC `tools/call` for the `board__sync` MCP tool on `/api/plane/mcp` (`scopes: ["health", "board_sync"]`), while Alstead Online's `/board` console UI uses `/api/plane/board` (`/[id]`) and `/api/plane/board/workshop/[id]/decide`. Cards filed in Workshop show on Alstead Online under **Workshop · <computer name>**. Alstead Online's cards show at the bottom of the Workshop Board under **Alstead Online**.

> **Alpha availability:** In Alstead Online (`https://alstead.asv-labs.com`), `/board` is currently **operator-lab gated** during the invite-gated alpha (`Free ($0)` while in alpha; nothing on sale yet). Standard alpha workspaces pair computers and share Memory over MCP without Board sync enabled.

## Turn it on

1. In Alstead Online, open **Workshop**. Under **Sync its Board** (Step 4 when operator-lab Board sync is enabled for your workspace), type this computer's name and click **Create a Board sync key** to mint an `alst_...` key scoped to `health` and `board_sync`. Copy the key — it is shown only once.
2. In Workshop, open **Settings → Connections → Alstead Board sync**. Fill in the Alstead Online address (`https://alstead.asv-labs.com`), this computer's name, and the key, then click **Turn on**.

It is off until you do this. Workshop sends nothing to Alstead Online by default.

## How it behaves & security boundary

- Every card has one home: the Board it was filed on. The other Board shows a copy via `board__sync` on `/api/plane/mcp` (and Alstead Online's `/board` UI reads/decides via `/api/plane/board` and `/api/plane/board/workshop/[id]/decide`).
- **Execution stays local:** Alstead Online never runs your local Workshop agents, never sees your local files, repositories, threads, or BYOS provider sign-ins, and cannot stop a local Workshop process. All agent runs triggered by Workshop cards execute strictly on your own computer.
- **Accept** or **Send back** works from either Board. The answer goes to the card's home and takes effect there within about 30 seconds.
- The `alst_` key is scoped only to `health` and `board_sync` so it can sync Board cards and accept/send-back actions without gaining email, billing, or general agent powers. Do not hand it to an untrusted agent.
- To stop syncing at any time, click **Turn off** in Workshop **Settings → Connections**, or revoke the key in Alstead Online under **Agents → Unbound tokens**.

For the full overview of Alstead Online and all six integration bridges, see [Alstead Online](./alstead-online.md).
