import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Replay } from '../feature';
import { keptSince, rowsOf } from './connections';
import type { Agent } from './connections';
import { storable } from './storable';
import type { Made, PutBack, UndoWays } from './desk';

const FieldSchema = z.object({ key: z.string().nullable(), label: z.string(), before: z.unknown(), after: z.unknown(), said: z.object({ before: z.unknown(), after: z.unknown() }).optional() });
const ChangeRow = z.object({
  id: z.string(),
  connection: z.string().nullable(),
  agent: z.string(),
  editor: z.string(),
  title: z.string(),
  thing: z.string(),
  pressed: z.string(),
  pressed_on: z.unknown(),
  input: z.record(z.string(), z.unknown()).nullable(),
  fields: z.array(FieldSchema),
  is_new: z.boolean(),
  made: z.string().nullable(),
  undoes: z.string().nullable(),
  undone_by: z.string().nullable(),
  at: z.union([z.date(), z.string()]).transform((at) => new Date(at).toISOString()),
});
type Row = z.infer<typeof ChangeRow>;

export type AgentChange = {
  id: string;
  // The name of the agent; empty where the person undid a change themselves.
  agent: string;
  editor: string;
  title: string;
  // What the first line of its editor says: its name, as a rule. Empty where it has none.
  thing: string;
  pressed: string;
  // Whether it was something new.
  isNew: boolean;
  fields: readonly { label: string; before: unknown; after: unknown }[];
  at: string;
  undoes: string | null;
  undone: boolean;
  // Why it cannot be undone, where it cannot.
  stays: string | null;
};

export type Changes = {
  record: (agent: Agent, made: Made, as?: { change: string | null; id: string }) => Promise<void>;
  // One change for each `key` of its editor, however often it is asked for.
  recordOnce: (agent: Agent, made: Made, key: string) => Promise<void>;
  // The newest 100 of a person's agents, or of one of them.
  list: (person: string, connection?: string) => Promise<AgentChange[]>;
  undo: (agent: Agent, id: string) => Promise<AgentChange>;
};

export type ChangesDeps = {
  replay: Replay;
  undo: Readonly<Record<string, UndoWays>> | undefined;
  putBack: (agent: Agent, change: Made) => Promise<PutBack>;
};

// The same id for the same words, in the form of a uuid.
const idOf = (...words: readonly string[]): string => {
  const hex = createHash('sha256').update(JSON.stringify(words)).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export const createChanges = ({ replay, undo: ways, putBack }: ChangesDeps): Changes => {
  const staysOf = (row: Row): string | null => {
    if (row.undone_by !== null) return 'It was undone already.';
    const way = ways?.[row.editor];
    if (row.is_new) return row.made === null || way?.made === undefined ? 'It made something new: take it away in its own editor.' : null;
    if (row.input === null) return 'Change it back in its editor.';
    const unkept = row.fields.filter((field) => field.key === null).map((field) => field.label);
    if (unkept.length > 0) return `Change it back in its editor (${unkept.join(', ')}).`;
    if (row.fields.length === 0) return way?.press?.[row.pressed] === undefined ? `There is no way back from "${row.pressed}" here: do it in its editor.` : null;
    return null;
  };
  const shown = (row: Row): AgentChange => ({
    id: row.id,
    agent: row.agent,
    editor: row.editor,
    title: row.title,
    thing: row.thing,
    pressed: row.pressed,
    isNew: row.is_new,
    fields: row.fields.map(({ label, said, ...value }) => ({ label, before: (said ?? value).before ?? null, after: (said ?? value).after ?? null })),
    at: row.at,
    undoes: row.undoes,
    undone: row.undone_by !== null,
    stays: staysOf(row),
  });
  // An agent is told of its own changes: another of the same person can be let more than it is.
  const find = async (agent: Agent, id: string): Promise<Row | undefined> => {
    if (!z.uuid().safeParse(id).success) return undefined;
    const row = ChangeRow.safeParse(rowsOf(await replay('agents/change', { id, person: agent.person }))[0]).data;
    return row === undefined || (agent.id !== null && row.connection !== agent.id) ? undefined : row;
  };

  const record: Changes['record'] = async (agent, made, as) => {
    const row = {
      ...made,
      pressed_on: storable(made.pressed_on),
      input: storable(made.input),
      fields: storable(made.fields),
      thing: storable(made.thing),
      id: as?.id ?? randomUUID(),
      connection: agent.id,
      person: agent.person,
      agent: agent.name,
      undoes: as?.change ?? null,
      at: new Date().toISOString(),
    };
    // That something was changed is kept, whatever is wrong with what it was: nobody keeps a change out of the list.
    await replay('agents/change-add', row).catch(async (error: unknown) => {
      console.error('[moss:agents] a change could not be kept with its fields, and is kept without them:', error);
      await replay('agents/change-add', { ...row, thing: '', pressed_on: null, input: null, fields: [] });
    });
  };

  const recordOnce: Changes['recordOnce'] = async (agent, made, key) => {
    const id = idOf(agent.person, made.editor, key);
    const isKept = async (): Promise<boolean> => rowsOf(await replay('agents/change', { id, person: agent.person })).length > 0;
    if (await isKept()) return;
    await record(agent, made, { change: null, id }).catch(async (error: unknown) => {
      if (!(await isKept())) throw error;
    });
  };

  return {
    record,
    recordOnce,
    list: async (person, connection) =>
      z
        .array(ChangeRow)
        .parse(rowsOf(await replay('agents/changes-of', { person, since: keptSince(), ...(connection === undefined ? {} : { connection }) })))
        .map(shown),
    undo: async (agent, id) => {
      const row = await find(agent, id);
      if (row === undefined) throw new Error('There is no such change.');
      const stays = staysOf(row);
      if (stays !== null) throw new Error(stays);
      // Marked before it is done, so of two at once one does it.
      const by = randomUUID();
      if (rowsOf(await replay('agents/change-undone', { id: row.id, by })).length === 0) throw new Error('It was undone already.');
      const giveUp = async (error: unknown): Promise<never> => {
        await replay('agents/change-not-undone', { id: row.id, by });
        throw error;
      };
      const { made, problem } = await putBack(agent, row).catch(giveUp);
      const last = made.length - 1;
      for (const [nth, one] of made.entries()) await record(agent, one, { change: row.id, id: nth === last && problem === undefined ? by : randomUUID() });
      if (problem !== undefined) return giveUp(new Error(problem));
      return shown({ ...row, undone_by: by });
    },
  };
};

const value = (said: unknown): string => (typeof said === 'string' ? `"${said}"` : JSON.stringify(said));

export const changeAsText = (change: AgentChange): string => {
  const what = change.isNew
    ? 'new'
    : change.fields.length === 0
      ? change.pressed
      : change.fields.map(({ label, before, after }) => (before === null && after === null ? label : `${label}: ${value(before)} → ${value(after)}`)).join('; ');
  const state = change.undone ? 'undone' : change.stays === null ? 'can be undone' : change.stays;
  const who = change.agent === '' ? 'the person' : change.agent;
  const where = `${change.title}${change.thing === '' ? '' : ` “${change.thing}”`}${change.undoes === null ? '' : ' (an undo)'}`;
  return `${change.id} · ${change.at} · ${who} · ${where} — ${what} (${state})`;
};
