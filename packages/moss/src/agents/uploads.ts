import { z } from 'zod';
import type { Changes } from './changes';
import { ON_THIS_MACHINE } from './clients';
import type { Agent } from './connections';
import type { Content, Tool } from './tools';

export type UploadFile = { name: string; type: string; size: number };
// `roles`: the agent's own, not the person's.
export type UploadBy = { person: string; agent: string; roles: readonly string[] };
export type UploadTarget = { id: string; url: string; method?: 'PUT' | 'POST'; headers?: Readonly<Record<string, string>>; until: Date };
export type Uploaded = { thing: string; answer: string };
export type UploadKind = {
  title: string;
  description: string;
  begin: (file: UploadFile, by: UploadBy) => Promise<UploadTarget>;
  finish: (id: string, by: UploadBy) => Promise<Uploaded>;
};

export type UploadsDeps = {
  changes: Pick<Changes, 'recordOnce'>;
  resolveIdentity: (principal: string) => Promise<{ roles: readonly string[]; actsFor?: string }>;
  waitMs?: number;
};

const MOST_FILES = 60;
// Of a call's answer. An address can be thousands of characters long, and one that is cut off is lost with its place.
const LONGEST_ANSWER = 40_000;
// A client gives up on a call after a while, and then nothing of its answer is heard: so long a call begins files, and so
// long it waits for each. What is begun goes on without it.
const LONGEST_CALL_MS = 30_000;
const WAIT_MS = 20_000;
const NOT_YET = Symbol('not yet');
const UNLISTED = ' It could not be kept in the list of changes: say file_sent for it again.';
// Of any alphabet, and in one line: a name is said again in the answer, where a line can be a command.
const isName = (text: string): boolean => !/[\\/]/.test(text) && text !== '.' && text !== '..';
const isOneLine = (text: string): boolean => !/[\p{Cc}\u2028\u2029]/u.test(text);

const TargetSchema = z.object({
  id: z.string().min(1),
  url: z.string().refine((url) => {
    if (/\s/.test(url) || !URL.canParse(url)) return false;
    const { protocol, hostname, pathname } = new URL(url);
    // curl puts the file's own name after an address that ends in a slash.
    return (protocol === 'https:' || (protocol === 'http:' && ON_THIS_MACHINE.test(hostname))) && !pathname.endsWith('/');
  }, 'is a whole address, https anywhere but on this machine, and does not end in a slash'),
  method: z.enum(['PUT', 'POST']).default('PUT'),
  headers: z.record(z.string().regex(/^[\w-]+$/), z.string().regex(/^[^\r\n]*$/)).default({}),
  until: z.date(),
});
const UploadedSchema = z.object({ thing: z.string(), answer: z.string() });

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const commandOf = ({ url, method, headers }: z.infer<typeof TargetSchema>): string =>
  [
    'curl --fail-with-body --globoff',
    `--request ${method}`,
    ...Object.entries(headers).map(([name, value]) => `--header ${quoted(`${name}: ${value}`)}`),
    "--upload-file 'THE_FILE'",
    quoted(url),
  ].join(' ');

const wordsOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const uploadTools = ({ changes, resolveIdentity, waitMs = WAIT_MS }: UploadsDeps, kinds: Readonly<Record<string, UploadKind>>): readonly Tool[] => {
  const Kind = z.enum(Object.keys(kinds)).describe(`What it is for. ${Object.entries(kinds).map(([id, { description }]) => `${id}: ${description}`).join(' ')}`);
  const Send = z
    .object({
      kind: Kind,
      files: z
        .array(
          z.object({
            name: z.string().min(1).max(255).refine(isOneLine, 'is one line').refine(isName, 'is a name without its folder').describe('The name of the file, without its folder.'),
            type: z.string().min(1).max(255).refine(isOneLine, 'is one line').describe('Its media type, such as image/jpeg or application/pdf.'),
            size: z.number().int().positive().describe('Its exact size in bytes, as it is on the disk.'),
          }).strict(),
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

  // `late`: the app is still at it. Nothing is begun beside it, or two of a call would be counted at once.
  type Told = { line: string; late?: boolean };
  // Answered `late` where it is not done by then. It goes on all the same.
  const within = async <Done, Late>(until: number, work: Promise<Done>, late: Late): Promise<Done | Late> => {
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<Late>((resolve) => {
      timer = setTimeout(() => resolve(late), Math.max(0, until - Date.now()));
    });
    try {
      return await Promise.race([work, waited]);
    } finally {
      clearTimeout(timer);
    }
  };

  // One after another: an app counts what is sent against a limit, and one refused does not stop the others. The roles are
  // asked for each: between two of them a person can have ended the connection, or taken back what it was let.
  const each = async <One>(agent: Agent, all: readonly One[], work: (one: One, by: UploadBy, until: number) => Promise<Told>): Promise<Content[]> => {
    const lines: string[] = [];
    let length = 0;
    const began = Date.now();
    for (const [nth, one] of all.entries()) {
      const left = `The last ${String(all.length - nth)}: nothing was done.`;
      if (length > LONGEST_ANSWER || Date.now() - began > LONGEST_CALL_MS) {
        lines.push(`${left} That is enough for one call: ask again for them.`);
        break;
      }
      const until = Date.now() + waitMs;
      const asked = resolveIdentity(agent.principal).catch((error: unknown) => {
        console.error('[moss:agents] what an agent may do could not be asked, in the middle of its files:', error);
        return undefined;
      });
      const now = await within(until, asked, undefined);
      if (now?.actsFor === undefined) {
        lines.push(`${left} ${now === undefined ? 'The app did not answer: ask again for them.' : 'What you may do here was ended.'}`);
        break;
      }
      const { line, late = false } = await work(one, { person: agent.person, agent: agent.principal, roles: now.roles }, until);
      lines.push(line);
      length += line.length;
      if (late) {
        const after = all.length - nth - 1;
        if (after > 0) lines.push(`The last ${String(after)}: nothing was done. Ask again for them, without the one the app is still at.`);
        break;
      }
    }
    return [{ type: 'text', text: lines.join('\n\n') }];
  };

  // Each time it is asked: where the first answer was lost, or could not be kept as a change, the next one makes up for it.
  const record = (agent: Agent, kind: string, upload: string, title: string, thing: string): Promise<string> =>
    changes.recordOnce(agent, { editor: `upload:${kind}`, title, thing, pressed: 'Upload', pressed_on: null, input: null, fields: [], is_new: true, made: null }, upload).then(
      () => '',
      (error: unknown) => {
        console.error('[moss:agents] an upload of an agent could not be kept in its changes:', error);
        return UNLISTED;
      },
    );

  return [
    {
      name: 'send_file',
      title: 'Send files',
      description:
        'Asks where to send files of the person’s: answers an address for each, or why it is not taken. Then send each file there yourself, with the command it gives or one like it, ' +
        'its path quoted for the shell, ' +
        'and say so with file_sent: until then nothing is kept. It takes no contents of a file, only its name, type and size. Send only files the person means for this app. ' +
        'An address takes one file and is a secret: whoever has it can use it.',
      readOnly: false,
      input: Send,
      run: async (agent, input) => {
        const { kind, files } = Send.parse(input);
        const { begin } = kindOf(kind);
        return each(agent, files, async (file, by, until) => {
          let given: UploadTarget | typeof NOT_YET;
          try {
            given = await within(until, begin(file, by), NOT_YET);
          } catch (error) {
            return { line: `${file.name}: not taken. ${wordsOf(error)}` };
          }
          if (given === NOT_YET) return { line: `${file.name}: the app has not answered yet. Ask for a new address for it later.`, late: true };
          const target = TargetSchema.safeParse(given);
          if (!target.success) {
            console.error(`[moss:agents] uploads.${kind}.begin answered an address no file can be sent to:`, z.prettifyError(target.error));
            return { line: `${file.name}: not taken. The app has no address for it: that is a fault of the app, not of the file.` };
          }
          return { line: `${file.name}: upload ${target.data.id}, until ${target.data.until.toISOString()}\n${commandOf(target.data)}` };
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
        return each(agent, uploads, async (upload, by, until) => {
          // Listed whenever it is done, also after the call has answered.
          const listed = (async () => finish(upload, by))().then((done) => {
            const read = UploadedSchema.safeParse(done);
            if (read.success) return { line: `${upload}: ${read.data.answer}`, recorded: record(agent, kind, upload, title, read.data.thing) };
            console.error(`[moss:agents] uploads.${kind}.finish answered nothing that can be told:`, z.prettifyError(read.error));
            const { data } = z.object({ thing: z.string() }).safeParse(done);
            return {
              line: `${upload}: the app did not say what became of it. That is a fault of the app.`,
              // Taken all the same: a change the person must be able to see.
              recorded: record(agent, kind, upload, title, data?.thing ?? ''),
            };
          });
          try {
            const told = await within(until, listed, NOT_YET);
            if (told === NOT_YET) return { line: `${upload}: the app is still at it, and what becomes of it is not known. Say file_sent for it again later.`, late: true };
            return { line: `${told.line}${await within(until, told.recorded, UNLISTED)}` };
          } catch (error) {
            return { line: `${upload}: not kept. ${wordsOf(error)}` };
          }
        });
      },
    },
  ];
};
