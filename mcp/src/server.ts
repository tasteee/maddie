import { LiveUnavailableError, type LiveLink } from './live';
import { ToolInputError } from './music';
import type { SongStoreT } from './songs';
import { INSTRUCTIONS, TOOLS } from './tools';

/**
 * A Model Context Protocol server over JSON-RPC 2.0, with no dependencies.
 * `handle` takes one parsed message and returns the response to send, or null for a notification.
 * The transport (stdio, a test, a browser bridge later) only moves messages.
 */

export const SERVER_INFO = { name: 'maddie', title: 'Maddie', version: '0.2.0' };

/** Newest first. A client asking for one of these gets it back; anything else gets the newest. */
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

type IdT = string | number | null;
type RequestT = { jsonrpc: '2.0'; id?: IdT; method: string; params?: Record<string, unknown> };
export type ResponseT =
  | { jsonrpc: '2.0'; id: IdT; result: unknown }
  | { jsonrpc: '2.0'; id: IdT; error: { code: number; message: string } };

export const ERRORS = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 } as const;

const isRequest = (value: unknown): value is RequestT =>
  typeof value === 'object' && value !== null && (value as RequestT).jsonrpc === '2.0' && typeof (value as RequestT).method === 'string';

const errorResponse = (id: IdT, code: number, message: string): ResponseT => ({ jsonrpc: '2.0', id, error: { code, message } });

export function createMcpServer({ store, live, log = () => {} }: { store: SongStoreT; live?: LiveLink; log?: (message: string) => void }) {
  const tools = new Map(TOOLS.map((tool) => [tool.name, tool]));

  async function callTool(params: Record<string, unknown> | undefined) {
    const name = params?.name;
    const tool = typeof name === 'string' ? tools.get(name) : undefined;
    if (!tool) return null;
    const args = params?.arguments ?? {};
    try {
      if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new ToolInputError('arguments must be an object.');
      const result = await tool.run(args as Record<string, unknown>, { store, live, label: tool.title });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] };
    } catch (error) {
      // Mistakes in the input go back to the model as a tool error it can read and fix.
      const isInputError = error instanceof ToolInputError || error instanceof LiveUnavailableError;
      if (!isInputError) log(`${tool.name} failed: ${(error as Error).stack ?? error}`);
      const message = isInputError ? (error as Error).message : `Something went wrong in ${tool.name}: ${(error as Error).message}`;
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  }

  async function handle(message: unknown): Promise<ResponseT | null> {
    if (!isRequest(message)) {
      const id = (message as { id?: IdT } | null)?.id ?? null;
      return errorResponse(id, ERRORS.invalidRequest, 'Not a JSON-RPC 2.0 request.');
    }
    const { id, method, params } = message;
    const isNotification = id === undefined;
    if (isNotification) return null;
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        const protocolVersion = typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
        return {
          jsonrpc: '2.0',
          id,
          result: { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
              name,
              title,
              description,
              inputSchema,
              annotations: { title, readOnlyHint: false, destructiveHint: false, openWorldHint: false, ...annotations },
            })),
          },
        };
      case 'tools/call': {
        const result = await callTool(params);
        if (!result) return errorResponse(id, ERRORS.invalidParams, `Unknown tool ${JSON.stringify(params?.name)}.`);
        return { jsonrpc: '2.0', id, result };
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } };
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } };
      default:
        return errorResponse(id, ERRORS.methodNotFound, `Maddie's MCP server doesn't handle "${method}".`);
    }
  }

  return { handle };
}

/** Parse one line from the stdio stream and answer it. Arrays (JSON-RPC batches) are answered as arrays. */
export async function handleLine(server: ReturnType<typeof createMcpServer>, line: string): Promise<ResponseT | ResponseT[] | null> {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return errorResponse(null, ERRORS.parse, 'That line is not valid JSON.');
  }
  if (Array.isArray(message)) {
    // One at a time, so two edits to the same song can't overwrite each other.
    const responses: ResponseT[] = [];
    for (const item of message) {
      const response = await server.handle(item);
      if (response) responses.push(response);
    }
    return responses.length ? responses : null;
  }
  return server.handle(message);
}

/** A store in memory, for tests and trying things out. */
export function createMemoryStore(files: Record<string, Uint8Array | string> = {}): SongStoreT & { files: Map<string, Uint8Array> } {
  const encoder = new TextEncoder();
  const map = new Map<string, Uint8Array>(Object.entries(files).map(([name, data]) => [name, typeof data === 'string' ? encoder.encode(data) : data]));
  const stamps = new Map<string, number>();
  return {
    location: 'memory',
    files: map,
    async list() {
      return [...map.keys()].filter((file) => !file.includes('/')).sort().map((file) => ({ file, modified: stamps.get(file) ?? 0 }));
    },
    async read(file) {
      const data = map.get(file);
      if (!data) throw new Error(`No file ${file}`);
      return data;
    },
    async write(file, data) {
      map.set(file, typeof data === 'string' ? encoder.encode(data) : data);
      stamps.set(file, Date.now());
    },
    async exists(file) {
      return map.has(file);
    },
  };
}
