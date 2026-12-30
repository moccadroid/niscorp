import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { deflateSync, crc32 } from 'node:zlib';
import { createSignal, defineTool, type Message } from '../src';
import * as dotenv from 'dotenv';
import { resolve } from 'path';

dotenv.config({ path: resolve(__dirname, '..', '.env') });

const hasAnthropicKey = !!process.env['ANTHROPIC_API_KEY'];

const weather = defineTool({
  name: 'weather',
  description: 'The current weather in a city.',
  input: z.object({ city: z.string() }),
  execute: ({ city }) => ({ city, sky: 'sunny', celsius: 21 }),
});

const redSquare = (): string => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.from([0, 0, 0, 64, 0, 0, 0, 64, 8, 2, 0, 0, 0]);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(64 * 3, Buffer.from([255, 0, 0]))]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: 64 }, () => row)));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]).toString('base64');
};

describe.skipIf(!hasAnthropicKey)('Anthropic integration', () => {
  const signal = createSignal('anthropic');

  it('completes a text prompt', async () => {
    const { response, meta } = await signal.complete('What is 2+2? Answer with just the number.');
    expect(response).toContain('4');
    expect(meta.usage.totalTokens).toBeGreaterThan(0);
    expect(meta.finishReason).toBe('stop');
  }, 60000);

  it('answers one step', async () => {
    const result = await signal.step({ messages: [{ role: 'user', content: 'Reply with the word yes.' }] });
    expect(result.content.toLowerCase()).toContain('yes');
    expect(result.usage.inputTokens).toBeGreaterThan(0);
  }, 60000);

  it('runs a tool while reasoning, with no reasoning carried between turns', async () => {
    const { response, meta } = await signal
      .systemPrompt('Be brief.')
      .options({ reasoningEffort: 'high' })
      .tools([weather])
      .complete('Which of Vienna and Graz is warmer? Use the tool for each.');
    expect(meta.toolCalls.map((call) => call.name)).toContain('weather');
    expect(response).toMatch(/21|same/i);
  }, 60000);

  it('returns output that fits a schema with limits and free keys', async () => {
    const { response } = await signal
      .schema(z.object({ name: z.string().min(1), age: z.number().int().min(0).max(150), likes: z.record(z.string(), z.number()) }))
      .complete('Extract: Alice is 30 years old. She gives tea 5 points and coffee 2.');
    expect(response).toMatchObject({ name: 'Alice', age: 30, likes: { tea: 5, coffee: 2 } });
  }, 60000);

  it('takes a tool with a tuple in it, and a history from another provider', async () => {
    const mark = defineTool({ name: 'mark', description: 'Marks a point.', input: z.object({ point: z.tuple([z.number(), z.number()]) }), execute: () => 'marked' });
    const { meta } = await signal
      .history([
        { role: 'user', content: 'Mark 1, 2.' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'functions.mark:0', name: 'mark', args: '{"point":[1,2]}' }] },
        { role: 'tool', toolCallId: 'functions.mark:0', name: 'mark', content: 'marked' },
        { role: 'assistant', content: 'Done.' },
      ])
      .tools([mark])
      .complete('Now mark 3, 4.');
    expect(meta.toolCalls[0]?.args).toEqual({ point: [3, 4] });
  }, 60000);

  it('sees an image', async () => {
    const { response } = await signal.complete([
      { type: 'text', text: 'What colour is this image? One word.' },
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: redSquare() } },
    ]);
    expect(response.toLowerCase()).toContain('red');
  }, 60000);

  it('follows a system message that comes after the first turn', async () => {
    const messages: Message[] = [
      { role: 'system', content: 'You name capitals.' },
      { role: 'user', content: 'Austria?' },
      { role: 'assistant', content: 'Vienna' },
      { role: 'system', content: 'That was rejected: answer again as JSON, {"capital": string}, and nothing else.' },
    ];
    const result = await signal.step({ messages, output: { accept: z.object({ capital: z.string() }) } });
    expect(result.outcome).toEqual({ kind: 'output', value: { capital: 'Vienna' } });
  }, 60000);
});
