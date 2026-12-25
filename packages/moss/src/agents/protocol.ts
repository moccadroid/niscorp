import { z } from 'zod';
import type { Agent } from './connections';
import { refuseUnstorable } from './storable';
import type { Tool } from './tools';

// The revision that has no handshake: each request says its version, and every result says it is complete.
const STATELESS = '2026-07-28';
const WITH_HANDSHAKE = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SUPPORTED = [STATELESS, ...WITH_HANDSHAKE];

const BATCHES = '2025-03-26';
const MOST_AT_ONCE = 20;

const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_KEY = 'io.modelcontextprotocol/serverInfo';

const CODES = { parse: -32700, request: -32600, method: -32601, params: -32602, header: -32020, version: -32022 } as const;

const RequestSchema = z.looseObject({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.looseObject({ _meta: z.looseObject({ [VERSION_KEY]: z.string().optional() }).optional() }).optional(),
});
const InitializeSchema = z.looseObject({ protocolVersion: z.string() });
const CallSchema = z.looseObject({ name: z.string(), arguments: z.record(z.string(), z.unknown()).nullish() });

export type Answer = { status: number; body?: unknown };

export type ProtocolDeps = { name: string; version: string; instructions: string; tools: readonly Tool[] };

type Asked = { id: string | number; method: string; params: Record<string, unknown>; stateless: boolean };

const failure = (status: number, id: string | number | undefined, code: number, message: string, data?: unknown): Answer => ({
  status,
  body: { jsonrpc: '2.0', ...(id === undefined ? {} : { id }), error: { code, message, ...(data === undefined ? {} : { data }) } },
});

// A name that is not plain in a header comes as `=?base64?…?=`.
const namedIn = (header: string | undefined): string | undefined => {
  const coded = /^=\?base64\?(.*)\?=$/.exec(header ?? '')?.[1];
  return coded === undefined ? header : Buffer.from(coded, 'base64').toString('utf8');
};

const words = (error: unknown): string => {
  if (error instanceof z.ZodError) return error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
  return error instanceof Error ? error.message : String(error);
};

export const createProtocol = ({ name, version, instructions, tools }: ProtocolDeps): ((agent: Agent, text: string, header: (name: string) => string | undefined) => Promise<Answer>) => {
  const serverInfo = { name, version };
  const capabilities = { tools: {} };
  const listed = tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.input, { target: 'draft-7' }),
    annotations: { title: tool.title, readOnlyHint: tool.readOnly, ...(tool.readOnly ? {} : { destructiveHint: true }), openWorldHint: false },
  }));

  const call = async (agent: Agent, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
    const { name: called, arguments: input } = CallSchema.parse(params);
    const tool = tools.find((one) => one.name === called);
    if (tool === undefined) return undefined;
    try {
      refuseUnstorable(input);
      return { content: await tool.run(agent, input ?? {}) };
    } catch (error) {
      return { content: [{ type: 'text', text: words(error) }], isError: true };
    }
  };

  const answer = async (agent: Agent, { id, method, params, stateless }: Asked): Promise<Answer> => {
    const done = (result: Record<string, unknown>): Answer => ({ status: 200, body: { jsonrpc: '2.0', id, result: stateless ? { resultType: 'complete', ...result } : result } });
    // What is listed is the same for every agent; what a tool answers is not.
    const kept = stateless ? { ttlMs: 0, cacheScope: 'private' } : {};
    if (method === 'initialize') {
      const asked = InitializeSchema.safeParse(params);
      if (!asked.success) return failure(400, id, CODES.params, words(asked.error));
      const agreed = WITH_HANDSHAKE.find((one) => one === asked.data.protocolVersion) ?? WITH_HANDSHAKE[0];
      return done({ protocolVersion: agreed, capabilities, serverInfo, instructions });
    }
    if (method === 'server/discover') return done({ supportedVersions: SUPPORTED, capabilities, instructions, ...kept, _meta: { [SERVER_KEY]: serverInfo } });
    if (method === 'ping') return done({});
    if (method === 'tools/list') return done({ tools: listed, ...kept });
    if (method === 'tools/call') {
      const asked = CallSchema.safeParse(params);
      if (!asked.success) return failure(stateless ? 400 : 200, id, CODES.params, words(asked.error));
      const result = await call(agent, params);
      return result === undefined ? failure(stateless ? 400 : 200, id, CODES.params, `There is no tool "${asked.data.name}".`) : done(result);
    }
    return failure(stateless ? 404 : 200, id, CODES.method, `There is no method "${method}".`);
  };

  const one = async (agent: Agent, body: unknown, header: (name: string) => string | undefined): Promise<Answer> => {
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) return failure(400, undefined, CODES.request, words(parsed.error));
    const { id, method, params = {} } = parsed.data;
    if (id === undefined) return { status: 202 };

    const inHeader = header('mcp-protocol-version');
    const inMeta = params._meta?.[VERSION_KEY];
    const asked = typeof inMeta === 'string' ? inMeta : inHeader;
    if (method !== 'initialize' && asked !== undefined && !SUPPORTED.includes(asked)) {
      return failure(400, id, CODES.version, 'Unsupported protocol version', { supported: SUPPORTED, requested: asked });
    }
    const stateless = method !== 'initialize' && typeof inMeta === 'string' && inMeta === STATELESS;
    if (stateless && (inHeader !== inMeta || header('mcp-method') !== method)) {
      return failure(400, id, CODES.header, 'The headers MCP-Protocol-Version and Mcp-Method say what the request says.');
    }
    if (stateless && method === 'tools/call' && namedIn(header('mcp-name')) !== params['name']) return failure(400, id, CODES.header, 'The header Mcp-Name says which tool the request calls.');
    return answer(agent, { id, method, params, stateless });
  };

  return async (agent, text, header) => {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return failure(400, undefined, CODES.parse, 'The body is not JSON.');
    }
    if (!Array.isArray(body)) return one(agent, body, header);
    // Several in one are of 2025-03-26 alone.
    const asked = header('mcp-protocol-version') ?? BATCHES;
    if (asked !== BATCHES || body.length === 0 || body.length > MOST_AT_ONCE) return failure(400, undefined, CODES.request, 'One request at a time.');
    const answers: unknown[] = [];
    for (const each of body) {
      const { body: said } = await one(agent, each, header);
      if (said !== undefined) answers.push(said);
    }
    return answers.length === 0 ? { status: 202 } : { status: 200, body: answers };
  };
};
