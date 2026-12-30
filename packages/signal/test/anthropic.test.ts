import { describe, it, expect } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { createSignal, defineTool, ErrorCode, type SignalOptions, type StepInputMessage, type StepRequest } from '../src';

type Params = Record<string, unknown>;

const fakeClient = (replies: Array<(params: Params) => unknown>) => {
  const sent: Params[] = [];
  const requestOptions: unknown[] = [];
  const client = {
    messages: {
      create: async (params: Params, options?: unknown) => {
        sent.push(params);
        requestOptions.push(options);
        const reply = replies[sent.length - 1];
        if (reply === undefined) throw new Error(`no reply scripted for call ${sent.length}`);
        return reply(params);
      },
    },
  };
  return { client, sent, requestOptions };
};

const collect = async (stream: AsyncIterable<unknown>): Promise<unknown[]> => {
  const events: unknown[] = [];
  for await (const event of stream) events.push(event);
  return events;
};

const streamOf = (events: unknown[]) => () =>
  (async function* () {
    for (const event of events) yield event;
  })();

const start = (usage: Record<string, unknown> = { input_tokens: 10, output_tokens: 1 }) => ({ type: 'message_start', message: { content: [], usage } });
const block = (index: number, content_block: Record<string, unknown>, ...deltas: Record<string, unknown>[]) => [
  { type: 'content_block_start', index, content_block },
  ...deltas.map((delta) => ({ type: 'content_block_delta', index, delta })),
  { type: 'content_block_stop', index },
];
const text = (index: number, ...pieces: string[]) => block(index, { type: 'text', text: '' }, ...pieces.map((piece) => ({ type: 'text_delta', text: piece })));
const end = (stop_reason: string, usage: Record<string, unknown> = { output_tokens: 5 }) => [{ type: 'message_delta', delta: { stop_reason }, usage }, { type: 'message_stop' }];

const answer = (blocks: unknown[], stop_reason = 'end_turn') => streamOf([start(), ...blocks, ...end(stop_reason)]);
const yes = answer(text(0, 'Yes.'));

const CACHED = { cache_control: { type: 'ephemeral' } };

const sentFor = async (request: Partial<StepRequest>): Promise<Params> => {
  const { client, sent } = fakeClient([yes]);
  await createSignal('anthropic', { apiKey: 'k', client }).step({ messages: [{ role: 'user', content: 'Hi' }], ...request });
  return sent[0] ?? {};
};

const lookup = { name: 'lookup', description: 'Look up.', parameters: { type: 'object', properties: {} } };

describe('anthropic — a tool loop over the stream', () => {
  it('threads two parallel calls and their results back as one turn each, and answers', async () => {
    const { client, sent } = fakeClient([
      streamOf([
        start(),
        ...text(0, 'Let me look.'),
        ...block(1, { type: 'tool_use', id: 'toolu_1', name: 'weather', input: {} }, { type: 'input_json_delta', partial_json: '{"city":' }, { type: 'input_json_delta', partial_json: '"Vienna"}' }),
        ...block(2, { type: 'tool_use', id: 'toolu_2', name: 'weather', input: {} }, { type: 'input_json_delta', partial_json: '{"city":"Graz"}' }),
        ...end('tool_use'),
      ]),
      streamOf([start(), ...text(0, 'Sunny ', 'in both.'), ...end('end_turn')]),
    ]);
    const weather = defineTool({
      name: 'weather',
      description: 'The weather in a city.',
      input: z.object({ city: z.string() }),
      execute: ({ city }) => `sunny in ${city}`,
    });

    const { response, meta } = await createSignal('anthropic', { apiKey: 'k', client })
      .systemPrompt('Be brief.')
      .tools([weather])
      .complete('Weather in Vienna and Graz?');

    expect(response).toBe('Sunny in both.');
    expect(meta.toolCalls.map(({ args }) => args)).toEqual([{ city: 'Vienna' }, { city: 'Graz' }]);
    expect(meta.usage).toEqual({ inputTokens: 20, outputTokens: 10, totalTokens: 30 });
    expect(meta.finishReason).toBe('stop');

    expect(sent[0]?.['system']).toEqual([{ type: 'text', text: expect.stringContaining('Be brief.'), ...CACHED }]);
    expect(sent[0]?.['tools']).toEqual([{ name: 'weather', description: 'The weather in a city.', input_schema: expect.objectContaining({ type: 'object' }) }]);
    expect(sent[1]?.['messages']).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Weather in Vienna and Graz?' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me look.' },
          { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Vienna' } },
          { type: 'tool_use', id: 'toolu_2', name: 'weather', input: { city: 'Graz' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: expect.stringContaining('sunny in Vienna') },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: expect.stringContaining('sunny in Graz'), ...CACHED },
        ],
      },
    ]);
  });

  it('streams reasoning apart from the text, and counts what came from the cache', async () => {
    const { client } = fakeClient([
      streamOf([
        start({ input_tokens: 10, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, output_tokens: 1 }),
        ...block(0, { type: 'thinking', thinking: '' }, { type: 'thinking_delta', thinking: 'Thinking it over.' }, { type: 'signature_delta', signature: 'x' }),
        ...text(1, 'Yes.'),
        ...end('end_turn', { input_tokens: null, output_tokens: 7 }),
      ]),
    ]);
    const events = await collect(createSignal('anthropic', { apiKey: 'k', client }).stepStream({ messages: [{ role: 'user', content: 'Hi' }] }));
    expect(events).toEqual([
      { type: 'reasoning', text: 'Thinking it over.' },
      { type: 'text', text: 'Yes.' },
      {
        type: 'done',
        result: expect.objectContaining({ content: 'Yes.', finishReason: 'stop', usage: { inputTokens: 350, outputTokens: 7, totalTokens: 357, reported: true } }),
      },
    ]);
  });
});

describe('anthropic — one step without streaming', () => {
  it('collects text, reasoning, calls and usage, and keeps the events', async () => {
    const { client } = fakeClient([
      answer([
        ...block(0, { type: 'thinking', thinking: '' }, { type: 'thinking_delta', thinking: 'Hm.' }),
        ...text(1, 'Look', 'ing.'),
        ...block(2, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }, { type: 'input_json_delta', partial_json: '{"num' }, { type: 'input_json_delta', partial_json: 'ber":7}' }),
      ], 'tool_use'),
    ]);
    const result = await createSignal('anthropic', { apiKey: 'k', client }).step({ messages: [{ role: 'user', content: 'Hi' }], tools: [lookup] });
    expect(result).toMatchObject({
      content: 'Looking.',
      reasoning: 'Hm.',
      toolCalls: [{ id: 'toolu_1', name: 'lookup', args: { number: 7 } }],
      finishReason: 'tool_calls',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, reported: true },
    });
    expect(result.raw).toEqual(expect.arrayContaining([start()]));
  });

  it.each([
    ['max_tokens', 'length'],
    ['model_context_window_exceeded', 'length'],
    ['stop_sequence', 'stop'],
    ['refusal', 'content_filter'],
    ['pause_turn', 'pause_turn'],
  ])('reports %s as %s', async (reason, expected) => {
    const { client } = fakeClient([answer([], reason)]);
    const result = await createSignal('anthropic', { apiKey: 'k', client }).step({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(result.finishReason).toBe(expected);
  });
});

describe('anthropic — what a conversation becomes', () => {
  const messagesFor = async (messages: StepInputMessage[]): Promise<unknown> => (await sentFor({ messages }))['messages'];

  it('keeps leading system messages apart, marks the first and the last for the cache, and leaves the turn unmarked', async () => {
    const params = await sentFor({
      messages: [
        { role: 'system', content: 'Always.' },
        { role: 'system', content: '  ' },
        { role: 'system', content: 'For this studio.' },
        { role: 'system', content: 'Today.' },
        { role: 'user', content: 'Hi' },
      ],
    });
    expect(params['system']).toEqual([
      { type: 'text', text: 'Always.', ...CACHED },
      { type: 'text', text: 'For this studio.' },
      { type: 'text', text: 'Today.', ...CACHED },
    ]);
    expect(params['messages']).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]);
  });

  it('puts a system message that comes later into the user turn, so that the request never ends on the assistant', async () => {
    expect(await messagesFor([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
      { role: 'system', content: 'Rejected: answer as JSON.' },
    ])).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nRejected: answer as JSON.\n</system-reminder>', ...CACHED }] },
    ]);
  });

  it('puts tool results before anything else in their turn', async () => {
    expect(await messagesFor([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'lookup', args: '{}' }, { id: 'b', name: 'lookup', args: '' }] },
      { role: 'tool', toolCallId: 'a', name: 'lookup', content: 'one' },
      { role: 'system', content: 'Hurry.' },
      { role: 'tool', toolCallId: 'b', name: 'lookup', content: 'two' },
    ])).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'lookup', input: {} }, { type: 'tool_use', id: 'b', name: 'lookup', input: {} }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'a', content: 'one' },
          { type: 'tool_result', tool_use_id: 'b', content: 'two' },
          { type: 'text', text: '<system-reminder>\nHurry.\n</system-reminder>', ...CACHED },
        ],
      },
    ]);
  });

  it.each(['{"numb', '[1]', 'null'])('sends arguments that are no object back inside one: %s', async (args) => {
    expect(await messagesFor([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'lookup', args }] },
      { role: 'tool', toolCallId: 'a', name: 'lookup', content: 'error' },
    ])).toEqual(expect.arrayContaining([{ role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'lookup', input: { INVALID_JSON: args } }] }]));
  });

  it('says that a message is empty, as the API takes no empty one', async () => {
    const empty = { type: 'text', text: '(empty message)' };
    expect(await messagesFor([{ role: 'system', content: 'Greet.' }, { role: 'user', content: ' ' }])).toEqual([{ role: 'user', content: [empty] }]);
    expect(await messagesFor([{ role: 'system', content: 'Greet.' }])).toEqual([{ role: 'user', content: [empty] }]);
  });

  it("rewrites another provider's call id, alike on the call and its result, and leaves its own", async () => {
    const messages = await messagesFor([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'f:0', name: 'lookup', args: '{}' }, { id: 'toolu_1-a', name: 'lookup', args: '{}' }] },
      { role: 'tool', toolCallId: 'f:0', name: 'lookup', content: 'one' },
      { role: 'tool', toolCallId: 'toolu_1-a', name: 'lookup', content: 'two' },
    ]);
    expect(messages).toMatchObject([
      {},
      { content: [{ id: 'id_663a30' }, { id: 'toolu_1-a' }] },
      { content: [{ tool_use_id: 'id_663a30' }, { tool_use_id: 'toolu_1-a' }] },
    ]);
  });

  it('sends images by address and as data', async () => {
    expect(await messagesFor([{
      role: 'user',
      content: [
        { type: 'text', text: 'Same?' },
        { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
        { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } },
      ],
    }])).toEqual([{
      role: 'user',
      content: [
        { type: 'text', text: 'Same?' },
        { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ],
    }]);
  });
});

describe('anthropic — options', () => {
  it('sends a token limit always, and nothing about thinking unless asked', async () => {
    const params = await sentFor({});
    expect(params).toEqual({ stream: true, model: 'claude-haiku-5-5', max_tokens: 16_384, messages: expect.any(Array) });
    expect(await sentFor({ options: { maxTokens: 100, stopSequences: ['END'] } })).toMatchObject({ max_tokens: 100, stop_sequences: ['END'] });
  });

  it('turns an effort into thinking that can be read, and none into no thinking', async () => {
    expect(await sentFor({ options: { reasoningEffort: 'high' } })).toMatchObject({ thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } });
    const none = await sentFor({ options: { reasoningEffort: 'none' } });
    expect(none['thinking']).toEqual({ type: 'disabled' });
    expect(none).not.toHaveProperty('output_config');
  });

  it('sends a json_schema beside the effort', async () => {
    const schema = { type: 'object', properties: {}, additionalProperties: false };
    const params = await sentFor({ options: { reasoningEffort: 'low' }, responseFormat: { type: 'json_schema', jsonSchema: { name: 'x', strict: false, schema } } });
    expect(params['output_config']).toEqual({ effort: 'low', format: { type: 'json_schema', schema } });
  });

  it.each([
    ['auto' as const, { type: 'auto' }],
    ['none' as const, { type: 'none' }],
    ['required' as const, { type: 'any' }],
    [{ name: 'lookup' }, { type: 'tool', name: 'lookup' }],
  ])('sends the tool choice %j', async (toolChoice, expected) => {
    expect((await sentFor({ tools: [lookup], toolChoice }))['tool_choice']).toEqual(expected);
  });

  it.each<SignalOptions>([{ temperature: 0 }, { topP: 1 }, { seed: 1 }])('refuses %j before anything is sent', async (options) => {
    const { client, sent } = fakeClient([yes]);
    const signal = createSignal('anthropic', { apiKey: 'k', client }).options(options);
    await expect(signal.complete('Hi')).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });
    await expect(signal.step({ messages: [{ role: 'user', content: 'Hi' }] })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });
    expect(sent).toHaveLength(0);
  });

  it('refuses an effort the API has no word for, and json_object', async () => {
    const { client, sent } = fakeClient([yes]);
    const signal = createSignal({ baseUrl: 'http://fake.local', adapter: 'anthropic', apiKey: 'k', model: 'm' }, { client });
    const messages: StepInputMessage[] = [{ role: 'user', content: 'Hi' }];
    await expect(signal.step({ messages, options: { reasoningEffort: 'minimal' } })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });
    await expect(signal.step({ messages, responseFormat: { type: 'json_object' } })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });
    expect(sent).toHaveLength(0);
  });
});

describe('anthropic — failures', () => {
  it('wraps what the provider throws, before the stream and in it', async () => {
    const raw = new Error('overloaded');
    const broken = async function* () {
      yield start();
      throw raw;
    };
    const { client } = fakeClient([() => { throw raw; }, () => { throw raw; }, broken]);
    const signal = createSignal('anthropic', { apiKey: 'k', client });
    const request = { messages: [{ role: 'user' as const, content: 'Hi' }] };
    const wrapped = { code: ErrorCode.PROVIDER_ERROR, context: { raw } };
    await expect(signal.step(request)).rejects.toMatchObject(wrapped);
    await expect(collect(signal.stepStream(request))).rejects.toMatchObject(wrapped);
    await expect(collect(signal.stepStream(request))).rejects.toMatchObject(wrapped);
  });

  it.each(['schema_enforcement_failed', 'refusal'])('fails a reply with calls the API says to discard: %s', async (reason) => {
    const call = block(0, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} });
    const { client } = fakeClient([answer(call, reason), answer(call, reason)]);
    const signal = createSignal('anthropic', { apiKey: 'k', client });
    const request = { messages: [{ role: 'user' as const, content: 'Hi' }], tools: [lookup] };
    await expect(signal.step(request)).rejects.toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
    await expect(collect(signal.stepStream(request))).rejects.toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
  });

  it('fails a stream that ends before the reply does', async () => {
    const half = streamOf([start(), ...text(0, 'Half')]);
    const { client } = fakeClient([half, half]);
    const signal = createSignal('anthropic', { apiKey: 'k', client });
    const request = { messages: [{ role: 'user' as const, content: 'Hi' }] };
    await expect(signal.step(request)).rejects.toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
    await expect(collect(signal.stepStream(request))).rejects.toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
  });

  it('refuses a client without messages.create', async () => {
    await expect(createSignal('anthropic', { apiKey: 'k', client: {} }).complete('Hi')).rejects.toThrow('client.messages.create');
  });

  it('refuses an answer cut off by a refusal where the caller asked for that', async () => {
    const { client } = fakeClient([streamOf([start(), ...text(0, '{"ok":true'), ...end('refusal')])]);
    const signal = createSignal('anthropic', { apiKey: 'k', client, refuseCutOff: true, retries: 0 }).schema(z.object({ ok: z.boolean() }));
    await expect(signal.complete('Hi')).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });
  });
});

describe('anthropic — through the real SDK', () => {
  const sse = (events: Array<{ type: string } & Record<string, unknown>>): Response =>
    new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

  it('reads the wire, and turns an error in the stream into a provider error', async () => {
    const replies = [
      sse([start(), ...text(0, 'Yes.'), ...end('end_turn')]),
      sse([start(), { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]),
    ];
    const client = new Anthropic({ apiKey: 'k', maxRetries: 0, fetch: async () => replies.shift() ?? new Response(null, { status: 500 }) });
    const signal = createSignal('anthropic', { apiKey: 'k', client });
    expect((await signal.complete('Hi')).response).toBe('Yes.');
    await expect(signal.complete('Hi')).rejects.toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
  });

  it('steps with a limit the SDK would not wait for in one piece', async () => {
    const client = new Anthropic({ apiKey: 'k', maxRetries: 0, fetch: async () => sse([start(), ...text(0, 'Yes.'), ...end('end_turn')]) });
    const result = await createSignal('anthropic', { apiKey: 'k', client }).step({ messages: [{ role: 'user', content: 'Hi' }], options: { maxTokens: 128_000 } });
    expect(result.content).toBe('Yes.');
  });

  it.each(['http://fake.local/v1', 'http://fake.local/v1/', 'http://fake.local'])('asks %s at /v1/messages', async (baseUrl) => {
    const asked: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (input) => {
      asked.push(String(input instanceof Request ? input.url : input));
      return sse([start(), ...text(0, 'Yes.'), ...end('end_turn')]);
    };
    try {
      await createSignal({ baseUrl, adapter: 'anthropic', apiKey: 'k', model: 'm' }).step({ messages: [{ role: 'user', content: 'Hi' }] });
    } finally {
      globalThis.fetch = real;
    }
    expect(asked).toEqual(['http://fake.local/v1/messages']);
  });
});
