import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { UploadBy, UploadFile, UploadKind } from '../src/agents';
import type { MossServer } from '../src';
import { caller, post, world } from './agents-world';

const ToolsSchema = z.object({ result: z.object({ tools: z.array(z.looseObject({ name: z.string(), inputSchema: z.unknown() })) }) });
const toolsOf = async (server: MossServer, key: string): Promise<z.infer<typeof ToolsSchema>['result']['tools']> =>
  ToolsSchema.parse(await (await post(server, key, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()).result.tools;

type Kept = { files: UploadFile[]; by: UploadBy[]; finished: string[] };
const papers = (over: Partial<UploadKind> = {}): { kept: Kept; uploads: Record<string, UploadKind> } => {
  const kept: Kept = { files: [], by: [], finished: [] };
  return {
    kept,
    uploads: {
      paper: {
        title: 'Papers',
        description: 'A PDF of up to 100 bytes.',
        begin: async (file, by) => {
          if (file.size > 100) throw new Error('It is larger than 100 bytes.');
          kept.files.push(file);
          kept.by.push(by);
          return { id: `up${String(kept.files.length)}`, url: `https://files.test/in/${String(kept.files.length)}?sig=a&b=it's`, headers: { 'content-type': file.type }, until: new Date('2030-01-01T10:00:00Z') };
        },
        finish: async (id) => {
          if (id !== 'up1') throw new Error('Nothing arrived for it.');
          const again = kept.finished.includes(id);
          kept.finished.push(id);
          return { thing: 'Prices', answer: 'kept as paper 7.', again };
        },
        ...over,
      },
    },
  };
};
const aPaper = { name: 'prices.pdf', type: 'application/pdf', size: 90 };

afterEach(() => vi.restoreAllMocks());

describe('files an agent sends', () => {
  it('are nothing an app takes until it says so', async () => {
    const { server, agents } = await world();
    const { key } = await agents.connect({ person: 'ada', name: 'Claude' });
    expect((await toolsOf(server, key)).map((tool) => tool.name)).not.toContain('send_file');
    const none = await world({ uploads: {} });
    const other = await none.agents.connect({ person: 'ada', name: 'Claude' });
    expect((await toolsOf(none.server, other.key)).map((tool) => tool.name)).not.toContain('send_file');
  });

  it('are told by what they are for, and by what the app takes', async () => {
    const { server, agents } = await world({ uploads: papers().uploads });
    const { key } = await agents.connect({ person: 'ada', name: 'Claude' });
    const tool = (await toolsOf(server, key)).find((one) => one.name === 'send_file');
    expect(JSON.stringify(tool?.inputSchema)).toContain('paper: A PDF of up to 100 bytes.');
    const begun = z
      .object({ result: z.object({ instructions: z.string() }) })
      .parse(await (await post(server, key, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })).json());
    expect(begun.result.instructions).toContain('only with send_file');
  });

  it('get an address each, and one refused does not stop the others', async () => {
    const { kept, uploads } = papers();
    const { server, agents } = await world({ uploads });
    const call = caller(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
    const { text, failed } = await call('send_file', { kind: 'paper', files: [{ ...aPaper, name: 'big.pdf', size: 101 }, aPaper] });
    expect(failed).toBe(false);
    expect(text).toContain('big.pdf: not taken. It is larger than 100 bytes.');
    expect(text).toContain('prices.pdf: upload up1, until 2030-01-01T10:00:00.000Z');
    expect(text).toContain(`curl --fail-with-body --request PUT --header 'content-type: application/pdf' --upload-file THE_FILE 'https://files.test/in/1?sig=a&b=it'\\''s'`);
    expect(kept.files).toEqual([aPaper]);
    expect(kept.by).toEqual([{ person: 'ada', agent: expect.stringMatching(/^agent:/), roles: ['agent'] }]);
  });

  it('are kept once the app looked at them, and are in the list of changes once', async () => {
    const { uploads } = papers();
    const { server, agents } = await world({ uploads });
    const call = caller(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
    await call('send_file', { kind: 'paper', files: [aPaper] });
    expect((await call('changes')).text).toBe('Nothing was changed yet.');
    const sent = (await call('file_sent', { kind: 'paper', uploads: ['up1', 'up2'] })).text;
    expect(sent).toContain('up1: kept as paper 7.');
    expect(sent).toContain('up2: not kept. Nothing arrived for it.');
    expect((await call('file_sent', { kind: 'paper', uploads: ['up1'] })).text).toBe('up1: kept as paper 7.');
    const changes = (await call('changes')).text;
    expect(changes.split('\n')).toHaveLength(1);
    expect(changes).toContain('Papers “Prices” — new');
    const id = changes.split(' ')[0];
    expect(await call('undo', { change: id })).toMatchObject({ failed: true, text: expect.stringContaining('It made something new') });
  });

  it('of a kind there is none of, of no size, and with their contents, are refused', async () => {
    const { kept, uploads } = papers();
    const { server, agents } = await world({ uploads });
    const call = caller(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
    for (const input of [
      { kind: 'toString', files: [aPaper] },
      { kind: 'paper', files: [{ ...aPaper, size: 0 }] },
      { kind: 'paper', files: [aPaper], data: 'JVBERi0=' },
      { kind: 'paper', files: Array.from({ length: 61 }, () => aPaper) },
    ])
      expect((await call('send_file', input)).failed).toBe(true);
    expect(kept.files).toEqual([]);
  });

  it('are given no address that is none, and no header that is two', async () => {
    for (const target of [{ url: 'javascript:alert(1)' }, { url: 'https://files.test/1', headers: { 'x-a': 'b\r\nx-c: d' } }]) {
      const { uploads } = papers({ begin: async () => ({ id: 'up1', until: new Date(), ...target }) });
      const { server, agents } = await world({ uploads });
      const call = caller(server, (await agents.connect({ person: 'ada', name: 'Claude' })).key);
      expect((await call('send_file', { kind: 'paper', files: [aPaper] })).failed).toBe(true);
    }
  });
});
