/**
 * Codex on a model server linked through Workshop's inference gateway. Codex declares Workshop's
 * MCP tools as a Responses `namespace` tool; the gateway flattens it to function tools on the way
 * up and gives calls back their namespace on the way down. Both steps use the gateway's own code.
 */
import {
  flattenNamespaceTools,
  makeResponseRestorer,
  type NamespaceNames,
} from "../../apps/server/src/inference/responsesNamespaceTools.ts";

type Json = Readonly<Record<string, unknown>>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Codex's namespace for Workshop's one MCP registration, `t3-code` (CodexAdapterV2). */
export const CODEX_T3_NAMESPACE = "mcp__t3_code";
/** How the runner names a Workshop call made through the namespace. */
export const codexLocalT3Name = (name: string) => `${CODEX_T3_NAMESPACE}__${name}`;
const isT3Namespace = (name: unknown) =>
  typeof name === "string" &&
  (name === CODEX_T3_NAMESPACE || name.startsWith(`${CODEX_T3_NAMESPACE}_`));

// Codex keeps these schema keywords, in this order, and sorts properties. Checked against a
// capture of Codex 0.167 declaring all of T3's tools.
const SCHEMA_KEYS = [
  "type",
  "description",
  "enum",
  "items",
  "minItems",
  "properties",
  "required",
  "additionalProperties",
  "anyOf",
] as const;

/** An MCP input schema as Codex declares it. Objects always get `properties`. */
export const codexToolSchema = (schema: unknown): unknown => {
  if (Array.isArray(schema)) return schema.map(codexToolSchema);
  if (!isRecord(schema)) return schema;
  const source =
    schema.type === "object" && schema.properties === undefined
      ? { ...schema, properties: {} }
      : schema;
  const result: Record<string, unknown> = {};
  for (const key of SCHEMA_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    result[key] =
      key === "properties" && isRecord(value)
        ? Object.fromEntries(
            Object.keys(value)
              .toSorted()
              .map((name) => [name, codexToolSchema(value[name])]),
          )
        : codexToolSchema(value);
  }
  return result;
};

/** Workshop tools by bare name, as the runner holds them. */
type T3Tool = {
  readonly name: string;
  readonly description?: unknown;
  readonly input_schema?: unknown;
};

/**
 * The captured tools with Workshop's tools from this checkout in Codex's namespace, sorted by name.
 * A capture from a build that registered a second server keeps only the first namespace.
 */
export const codexLocalTools = (
  captured: ReadonlyArray<unknown>,
  t3: ReadonlyArray<T3Tool>,
): ReadonlyArray<unknown> => {
  const declared = t3
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((tool) => ({
      type: "function",
      name: tool.name,
      description: typeof tool.description === "string" ? tool.description : "",
      strict: false,
      parameters: codexToolSchema(tool.input_schema),
    }));
  return captured.flatMap((tool) =>
    isRecord(tool) && tool.type === "namespace" && isT3Namespace(tool.name)
      ? tool.name === CODEX_T3_NAMESPACE
        ? [{ ...tool, tools: declared }]
        : []
      : [tool],
  );
};

/** What Workshop's gateway sends upstream for a body Codex sent, and the names it restores. */
export const gatewayRequest = (
  body: Json,
): { readonly body: Json; readonly names: NamespaceNames } => {
  const flat = flattenNamespaceTools({ ...body });
  return flat === undefined ? { body, names: new Map() } : flat;
};

/** The upstream response as Codex gets it back from the gateway. */
export const gatewayResponse = (names: NamespaceNames, raw: string): unknown => {
  if (names.size === 0) return JSON.parse(raw);
  const restorer = makeResponseRestorer(names, false);
  restorer.push(new TextEncoder().encode(raw));
  return JSON.parse(new TextDecoder().decode(restorer.flush()));
};

/** An upstream event stream as Codex gets it back from the gateway, still as event text. */
export const gatewayStream = (names: NamespaceNames, raw: string): string => {
  if (names.size === 0) return raw;
  const restorer = makeResponseRestorer(names, true);
  const head = restorer.push(new TextEncoder().encode(raw));
  return new TextDecoder().decode(head) + new TextDecoder().decode(restorer.flush());
};

/** A function call as Codex replays it: Workshop calls carry their namespace. */
export const codexLocalCall = (callId: string, name: string, args: unknown) => {
  const bare = name.startsWith(`${CODEX_T3_NAMESPACE}__`)
    ? name.slice(CODEX_T3_NAMESPACE.length + 2)
    : undefined;
  return {
    type: "function_call",
    call_id: callId,
    ...(bare === undefined ? { name } : { namespace: CODEX_T3_NAMESPACE, name: bare }),
    arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
  };
};

/** The runner's name for a call in a response: namespaced Workshop calls get one prefix. */
export const codexLocalCallName = (item: Json) =>
  isT3Namespace(item.namespace) ? codexLocalT3Name(String(item.name)) : String(item.name);

/**
 * Tool output as Codex 0.167 words it for the model, from the capture: MCP results get a wall
 * time, exec_command results also a chunk id, exit code and token count.
 */
export const codexLocalOutput = (name: string, output: string, failed: boolean) =>
  name.startsWith(`${CODEX_T3_NAMESPACE}__`)
    ? `Wall time: 0.0000 seconds\nOutput:\n${output}`
    : name === "exec_command"
      ? `Chunk ID: 000001\nWall time: 0.0000 seconds\nProcess exited with code ${
          failed ? (/^Exit code (\d+)/.exec(output)?.[1] ?? "1") : "0"
        }\nOriginal token count: ${Math.ceil(output.length / 4)}\nOutput:\n${output.replace(/^Exit code \d+\n?/, "")}\n`
      : output;

/** Claude-shaped prior shell and file calls as Codex's exec_command. */
export const codexLocalPriorInput = (
  name: string,
  input: unknown,
): { name: string; input: unknown } => {
  const args = isRecord(input) ? input : {};
  if (name === "Bash") return { name: "exec_command", input: { cmd: args.command } };
  if (name === "Read" || name === "Write" || name === "Edit") {
    const file = JSON.stringify(String(args.file_path ?? ""));
    const cmd =
      name === "Read"
        ? `cat ${file}`
        : name === "Write"
          ? `cat > ${file} <<'EVAL_EOF'\n${String(args.content ?? "")}\nEVAL_EOF`
          : `python3 -c ${JSON.stringify(`from pathlib import Path; p=Path(${file}); p.write_text(p.read_text().replace(${JSON.stringify(args.old_string)}, ${JSON.stringify(args.new_string)}))`)}`;
    return { name: "exec_command", input: { cmd } };
  }
  return { name, input };
};
