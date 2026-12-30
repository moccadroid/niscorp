import type { ChatAdapter, ContentPart, Message, ProviderRequest, ProviderResponse, ProviderStreamDelta, ReasoningEffort } from '../types';
import { SignalError, ErrorCode } from '../errors';
import { EMPTY_USER_MESSAGE, laterSystemMessage, unparsedArguments } from '../transport/protocol';
import { loadSdkFn, type SdkConfig } from '../utils/sdk-loader';

type Block = Record<string, unknown> & { type: string };

type Turn = { role: 'user' | 'assistant'; content: Block[] };

type MessagesUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
};

type MessagesStreamEvent = {
  type: string;
  index?: number;
  message?: { usage?: MessagesUsage };
  content_block?: { type: string; id?: string; name?: string };
  delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string | null };
  usage?: MessagesUsage;
};

type RequestOptions = { signal?: AbortSignal };

type MessagesCreateFn = (params: Record<string, unknown> & { stream: true }, options?: RequestOptions) => Promise<AsyncIterable<MessagesStreamEvent>>;

// The API has no default of its own. Thinking counts towards it.
const DEFAULT_MAX_TOKENS = 16_384;

const EFFORTS: ReadonlySet<ReasoningEffort> = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

const CACHED = { cache_control: { type: 'ephemeral' } };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// The API refuses a text block with nothing but whitespace in it.
const textBlocks = (text: string): Block[] => (text.trim() === '' ? [] : [{ type: 'text', text }]);

const translateContent = (parts: ContentPart[]): Block[] =>
  parts.flatMap((part): Block[] => {
    if (part.type === 'text') return textBlocks(part.text);
    const source = part.source.type === 'url'
      ? { type: 'url', url: part.source.url }
      : { type: 'base64', media_type: part.source.mediaType, data: part.source.data };
    return [{ type: 'image', source }];
  });

// The input must go back as an object, also when what the model wrote was none.
const inputOf = (args: string): Record<string, unknown> => {
  if (args.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(args);
    return isRecord(parsed) ? parsed : unparsedArguments(args);
  } catch {
    return unparsedArguments(args);
  }
};

// The API refuses an id with any other character in it, and a history can hold another provider's (`functions.lookup:0`).
const callIdOf = (id: string): string =>
  /^[\w-]+$/.test(id) ? id : `id_${Array.from(new TextEncoder().encode(id), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;

const orEmptyMessage = (blocks: Block[]): Block[] => (blocks.length > 0 ? blocks : [{ type: 'text', text: EMPTY_USER_MESSAGE }]);

const translateMessage = (msg: Message): Turn => {
  switch (msg.role) {
    case 'system':
      // Only newer models take a system message among the turns, and none takes one after an assistant's.
      return { role: 'user', content: msg.content.trim() === '' ? [] : textBlocks(laterSystemMessage(msg.content)) };
    case 'user':
      return { role: 'user', content: orEmptyMessage(typeof msg.content === 'string' ? textBlocks(msg.content) : translateContent(msg.content)) };
    case 'assistant':
      return {
        role: 'assistant',
        content: [
          ...textBlocks(msg.content),
          ...(msg.toolCalls ?? []).map((call) => ({ type: 'tool_use', id: callIdOf(call.id), name: call.name, input: inputOf(call.args) })),
        ],
      };
    case 'tool':
      return { role: 'user', content: [{ type: 'tool_result', tool_use_id: callIdOf(msg.toolCallId), content: msg.content }] };
  }
};

// One turn per side, and in it the tool results first: the API refuses calls whose results are split over turns or
// come after other content.
const turnsOf = (messages: Message[]): Turn[] => {
  const turns: Turn[] = [];
  for (const { role, content } of messages.map(translateMessage)) {
    if (content.length === 0) continue;
    const open = turns.at(-1);
    if (open?.role === role) open.content.push(...content);
    else turns.push({ role, content });
  }
  if (turns.length === 0) turns.push({ role: 'user', content: orEmptyMessage([]) });
  const isResult = (block: Block): boolean => block.type === 'tool_result';
  return turns.map(({ role, content }) => ({ role, content: [...content.filter(isResult), ...content.filter((block) => !isResult(block))] }));
};

const cachedAt = (blocks: Block[], isEnd: (index: number) => boolean): Block[] =>
  blocks.map((block, index) => (isEnd(index) ? { ...block, ...CACHED } : block));

const refuseUnsupported = (request: ProviderRequest): void => {
  for (const option of ['temperature', 'topP', 'seed'] as const) {
    if (request.options?.[option] !== undefined) {
      throw new SignalError(`The Messages API takes no ${option}`, ErrorCode.VALIDATION_FAILED, { option });
    }
  }
  const effort = request.options?.reasoningEffort;
  if (effort !== undefined && !EFFORTS.has(effort)) {
    throw new SignalError(`The Messages API takes no reasoningEffort "${effort}"`, ErrorCode.VALIDATION_FAILED, { option: 'reasoningEffort' });
  }
  if (request.responseFormat?.type === 'json_object') {
    throw new SignalError('The Messages API has no json_object format: send a json_schema', ErrorCode.VALIDATION_FAILED, { option: 'responseFormat' });
  }
};

const toolChoiceOf = (choice: NonNullable<ProviderRequest['toolChoice']>): Record<string, unknown> => {
  if (typeof choice !== 'string') return { type: 'tool', name: choice.name };
  return { type: choice === 'required' ? 'any' : choice };
};

const buildParams = (request: ProviderRequest): Record<string, unknown> => {
  refuseUnsupported(request);
  const firstTurn = request.messages.findIndex((msg) => msg.role !== 'system');
  const head = firstTurn === -1 ? request.messages : request.messages.slice(0, firstTurn);
  const system = head.flatMap((msg) => (msg.role === 'system' ? textBlocks(msg.content) : []));
  const turns = turnsOf(request.messages.slice(head.length));
  const goesOn = request.tools !== undefined || turns.some((turn) => turn.role === 'assistant');

  const params: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.options?.maxTokens ?? DEFAULT_MAX_TOKENS,
    messages: turns.map(({ role, content }, at) => ({
      role,
      content: goesOn && at === turns.length - 1 ? cachedAt(content, (index) => index === content.length - 1) : content,
    })),
  };
  // The first block as well as the last: apps put what never changes first, and what changes per call after it.
  if (system.length > 0) params['system'] = cachedAt(system, (index) => index === 0 || index === system.length - 1);
  if (request.tools !== undefined) {
    params['tools'] = request.tools.map(({ function: fn }) => ({ name: fn.name, description: fn.description, input_schema: fn.parameters }));
  }
  if (request.toolChoice !== undefined) params['tool_choice'] = toolChoiceOf(request.toolChoice);
  if (request.options?.stopSequences !== undefined) params['stop_sequences'] = request.options.stopSequences;

  const effort = request.options?.reasoningEffort;
  if (effort !== undefined) {
    params['thinking'] = effort === 'none' ? { type: 'disabled' } : { type: 'adaptive', display: 'summarized' };
  }
  const outputConfig = {
    ...(effort !== undefined && effort !== 'none' && { effort }),
    ...(request.responseFormat?.type === 'json_schema' && { format: { type: 'json_schema', schema: request.responseFormat.jsonSchema.schema } }),
  };
  if (Object.keys(outputConfig).length > 0) params['output_config'] = outputConfig;
  return params;
};

const usageOf = (usage: MessagesUsage | undefined): ProviderResponse['usage'] => {
  // `input_tokens` leaves out what was read from the cache or written to it.
  const inputTokens = (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);
  const outputTokens = usage?.output_tokens ?? 0;
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
};

// Reported in the chat-completions words the other adapters use.
const FINISH_REASONS: Record<string, string> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};

const finishReasonOf = (reason: string | null | undefined, hasCalls: boolean, raw: unknown): string => {
  // The API says to discard such a reply and to run none of its calls: a refusal can cut one off midway.
  if (reason === 'schema_enforcement_failed') {
    throw new SignalError('Provider error: the reply never matched the json_schema', ErrorCode.PROVIDER_ERROR, { raw });
  }
  if (reason === 'refusal' && hasCalls) {
    throw new SignalError('Provider error: the reply was refused while it called a tool', ErrorCode.PROVIDER_ERROR, { raw });
  }
  return reason ? FINISH_REASONS[reason] ?? reason : 'unknown';
};

const providerError = (prefix: string, error: unknown): SignalError =>
  error instanceof SignalError
    ? error
    : new SignalError(`${prefix}: ${error instanceof Error ? error.message : String(error)}`, ErrorCode.PROVIDER_ERROR, { raw: error });

export const createAnthropicAdapter = async (config: SdkConfig): Promise<ChatAdapter> => {
  const messagesCreate = await loadSdkFn<MessagesCreateFn>(
    '@anthropic-ai/sdk',
    // The SDK's own paths begin with /v1.
    { ...config, baseUrl: config.baseUrl.replace(/\/v1\/?$/, '') },
    ['messages', 'create'],
    { message: 'Failed to initialize Anthropic SDK', code: ErrorCode.MISSING_SDK },
    true,
  );

  async function* deltasOf(request: ProviderRequest, options: RequestOptions | undefined, seen: (event: MessagesStreamEvent) => void): AsyncIterable<ProviderStreamDelta> {
    const events = await messagesCreate({ ...buildParams(request), stream: true }, options);
    // The API numbers every content block; a tool_call delta's index counts calls only.
    const callIndexes = new Map<number, number>();
    let usage: MessagesUsage = {};
    let finished = false;
    for await (const event of events) {
      seen(event);
      const index = event.index ?? 0;
      switch (event.type) {
        case 'message_start':
          usage = event.message?.usage ?? {};
          yield { type: 'usage', ...usageOf(usage) };
          break;
        case 'content_block_start':
          if (event.content_block?.type === 'tool_use') {
            callIndexes.set(index, callIndexes.size);
            yield { type: 'tool_call', index: callIndexes.size - 1, id: event.content_block.id, name: event.content_block.name };
          }
          break;
        case 'content_block_delta': {
          const callIndex = callIndexes.get(index);
          if (event.delta?.type === 'text_delta' && event.delta.text) yield { type: 'text', text: event.delta.text };
          if (event.delta?.type === 'thinking_delta' && event.delta.thinking) yield { type: 'reasoning', text: event.delta.thinking };
          if (event.delta?.type === 'input_json_delta' && callIndex !== undefined) {
            yield { type: 'tool_call', index: callIndex, argsFragment: event.delta.partial_json };
          }
          break;
        }
        case 'message_delta': {
          // It may repeat only some of the counts message_start gave.
          usage = { ...usage, ...Object.fromEntries(Object.entries(event.usage ?? {}).filter(([, count]) => count !== null)) };
          const finishReason = finishReasonOf(event.delta?.stop_reason, callIndexes.size > 0, event);
          finished = true;
          yield { type: 'usage', ...usageOf(usage) };
          yield { type: 'finish', finishReason };
          break;
        }
      }
    }
    // The SDK ends the events of an aborted request without an error.
    if (!finished && !options?.signal?.aborted) {
      throw new SignalError('Provider stream error: the stream ended before the reply did', ErrorCode.PROVIDER_ERROR);
    }
  }

  async function* chatStream(request: ProviderRequest, options?: RequestOptions): AsyncIterable<ProviderStreamDelta> {
    try {
      yield* deltasOf(request, options, () => undefined);
    } catch (error) {
      throw providerError('Provider stream error', error);
    }
  }

  // Asked for as a stream too: a long reply sent in one piece outlasts the wait of Node's fetch, and the SDK then asks again.
  const chat = async (request: ProviderRequest, options?: RequestOptions): Promise<ProviderResponse> => {
    const raw: MessagesStreamEvent[] = [];
    const calls: Array<{ id: string; name: string; args: string }> = [];
    let content = '';
    let reasoning = '';
    let finishReason = 'unknown';
    let usage = usageOf(undefined);
    try {
      for await (const delta of deltasOf(request, options, (event) => raw.push(event))) {
        switch (delta.type) {
          case 'text':
            content += delta.text;
            break;
          case 'reasoning':
            reasoning += delta.text;
            break;
          case 'tool_call': {
            const call = calls[delta.index] ?? { id: '', name: '', args: '' };
            calls[delta.index] = { id: delta.id ?? call.id, name: delta.name ?? call.name, args: call.args + (delta.argsFragment ?? '') };
            break;
          }
          case 'usage':
            usage = { inputTokens: delta.inputTokens, outputTokens: delta.outputTokens, totalTokens: delta.totalTokens };
            break;
          case 'finish':
            finishReason = delta.finishReason;
            break;
        }
      }
    } catch (error) {
      throw providerError('Provider error', error);
    }
    return {
      content,
      ...(calls.length > 0 && { toolCalls: calls }),
      ...(reasoning !== '' && { reasoning }),
      usage,
      finishReason,
      raw,
    };
  };

  return { kind: 'chat', id: 'anthropic', chat, chatStream };
};
