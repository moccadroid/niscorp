import { z } from 'zod';
import type { Changes } from './changes';
import type { Agent } from './connections';
import type { Content, Tool } from './tools';

export type UploadFile = { name: string; type: string; size: number };
// `roles`: the agent's own, not the person's.
export type UploadBy = { person: string; agent: string; roles: readonly string[] };
export type UploadTarget = { id: string; url: string; method?: 'PUT' | 'POST'; headers?: Readonly<Record<string, string>>; until: Date };
export type Uploaded = { thing: string; answer: string; again?: boolean };
export type UploadKind = {
  title: string;
  description: string;
  begin: (file: UploadFile, by: UploadBy) => Promise<UploadTarget>;
  finish: (id: string, by: UploadBy) => Promise<Uploaded>;
};

export type UploadsDeps = {
  changes: Pick<Changes, 'record'>;
  resolveIdentity: (principal: string) => Promise<{ roles: readonly string[] }>;
};

const MOST_FILES = 60;

const TargetSchema = z.object({
  id: z.string().min(1),
  url: z.url({ protocol: /^https?$/ }),
  method: z.enum(['PUT', 'POST']).default('PUT'),
  headers: z.record(z.string().regex(/^[\w-]+$/), z.string().regex(/^[^\r\n]*$/)).default({}),
  until: z.date(),
});

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const commandOf = ({ url, method, headers }: z.infer<typeof TargetSchema>): string =>
  ['curl --fail-with-body', `--request ${method}`, ...Object.entries(headers).map(([name, value]) => `--header ${quoted(`${name}: ${value}`)}`), '--upload-file THE_FILE', quoted(url)].join(' ');

const wordsOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const uploadTools = ({ changes, resolveIdentity }: UploadsDeps, kinds: Readonly<Record<string, UploadKind>>): readonly Tool[] => {
  const Kind = z.enum(Object.keys(kinds)).describe(`What it is for. ${Object.entries(kinds).map(([id, { description }]) => `${id}: ${description}`).join(' ')}`);
  const Send = z
    .object({
      kind: Kind,
      files: z
        .array(
          z.object({
            name: z.string().min(1).max(255).describe('The name of the file, without its folder.'),
            type: z.string().min(1).max(255).describe('Its media type, such as image/jpeg or application/pdf.'),
            size: z.number().int().positive().describe('Its exact size in bytes, as it is on the disk.'),
          }),
        )
        .min(1)
        .max(MOST_FILES),
    })
    .strict();
  const Sent = z.object({ kind: Kind, uploads: z.array(z.string()).min(1).max(MOST_FILES).describe('The ids send_file gave, of the files that were sent.') }).strict();

  const kindOf = (id: string): UploadKind => {
    const kind = Object.hasOwn(kinds, id) ? kinds[id] : undefined;
    if (kind === undefined) throw new Error(`Nothing takes "${id}" here.`);
    return kind;
  };
  const byOf = async (agent: Agent): Promise<UploadBy> => ({ person: agent.person, agent: agent.principal, roles: (await resolveIdentity(agent.principal)).roles });

  // One after another: an app counts what is sent against a limit, and one refused does not stop the others.
  const each = async <One>(all: readonly One[], work: (one: One) => Promise<string>): Promise<Content[]> => {
    const lines: string[] = [];
    for (const one of all) lines.push(await work(one));
    return [{ type: 'text', text: lines.join('\n\n') }];
  };

  const record = (agent: Agent, id: string, title: string, thing: string): Promise<string> =>
    changes.record(agent, { editor: `upload:${id}`, title, thing, pressed: 'Upload', pressed_on: null, input: null, fields: [], is_new: true, made: null }).then(
      () => '',
      (error: unknown) => {
        console.error('[moss:agents] an upload of an agent could not be kept in its changes:', error);
        return ' It could not be kept in the list of changes.';
      },
    );

  return [
    {
      name: 'send_file',
      title: 'Send files',
      description:
        'Asks where to send files of the person’s: answers an address for each, or why it is not taken. Then send each file there yourself, with the command it gives or one like it, ' +
        'and say so with file_sent: until then nothing is kept. It takes no contents of a file, only its name, type and size. Send only files the person means for this app. ' +
        'An address takes one file and is a secret: whoever has it can use it.',
      readOnly: false,
      input: Send,
      run: async (agent, input) => {
        const { kind, files } = Send.parse(input);
        const { begin } = kindOf(kind);
        const by = await byOf(agent);
        return each(files, async (file) => {
          let given: UploadTarget;
          try {
            given = await begin(file, by);
          } catch (error) {
            return `${file.name}: not taken. ${wordsOf(error)}`;
          }
          const target = TargetSchema.parse(given);
          return `${file.name}: upload ${target.id}, until ${target.until.toISOString()}\n${commandOf(target)}`;
        });
      },
    },
    {
      name: 'file_sent',
      title: 'Say files were sent',
      description: 'Says that files were sent to the addresses send_file gave. The app looks at each and answers what became of it, with the id to use in an editor, or what is wrong with it.',
      readOnly: false,
      input: Sent,
      run: async (agent, input) => {
        const { kind, uploads } = Sent.parse(input);
        const { finish, title } = kindOf(kind);
        const by = await byOf(agent);
        return each(uploads, async (upload) => {
          let done: Uploaded;
          try {
            done = await finish(upload, by);
          } catch (error) {
            return `${upload}: not kept. ${wordsOf(error)}`;
          }
          const note = done.again === true ? '' : await record(agent, kind, title, done.thing);
          return `${upload}: ${done.answer}${note}`;
        });
      },
    },
  ];
};
