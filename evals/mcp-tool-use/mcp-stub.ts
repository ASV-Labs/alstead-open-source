// @effect-diagnostics nodeBuiltinImport:off
/**
 * An HTTP MCP server for capture-local.ts, reached the way Workshop's own is: a URL and a bearer
 * header. It lists the tools it is given and answers any call with `{"ok":true}`.
 */
import * as NodeHttp from "node:http";

type Json = Readonly<Record<string, unknown>>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const startMcpStub = async (
  tools: ReadonlyArray<unknown>,
): Promise<{ readonly url: string; readonly close: () => void }> => {
  const server = NodeHttp.createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const message: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (!isRecord(message) || message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const params = isRecord(message.params) ? message.params : {};
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: params.protocolVersion ?? "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "t3-code", version: "0.0.0" },
            }
          : message.method === "tools/list"
            ? { tools }
            : message.method === "tools/call"
              ? {
                  content: [{ type: "text", text: '{"ok":true}' }],
                  structuredContent: { ok: true },
                }
              : {};
      response.writeHead(200, {
        "content-type": "application/json",
        ...(message.method === "initialize" ? { "mcp-session-id": "capture" } : {}),
      });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = isRecord(address) ? Number(address.port) : 0;
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => server.close() };
};
