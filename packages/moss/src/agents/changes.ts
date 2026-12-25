import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Replay } from '../feature';
import { rowsOf } from './connections';
import type { Agent } from './connections';
import type { Made, UndoWays } from './desk';

const FieldSchema = z.object({ key: z.string().nullable(), label: z.string(), before: z.unknown(), after: z.unknown() });
const ChangeRow = z.object({
  id: z.string(),
  agent: z.string(),
  editor: z.string(),
  title: z.string(),
  thing: z.string(),
  pressed: z.string(),
  input: z.record(z.string(), z.unknown()).nullable(),
  fields: z.array(FieldSchema),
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
  // New, as far as it is known.
  isNew: boolean;
  fields: readonly { label: string; before: unknown; after: unknown }[];
  at: string;
  undoes: string | null;
  undone: boolean;
  // Why it cannot be undone, where it cannot.
  stays: string | null;
};

export type Changes = {
  record: (agent: Agent, made: Made, undoes?: string) => Promise<string>;
  list: (person: string) => Promise<AgentChange[]>;
  undo: (agent: Agent, id: string) => Promise<AgentChange>;
};

export type ChangesDeps = {
  replay: Replay;
  undo: Readonly<Record<string, UndoWays>> | undefined;
  putBack: (agent: Agent, change: Made) => Promise<Made>;
};

export const createChanges = ({ replay, undo: ways, putBack }: ChangesDeps): Changes => {
  const staysOf = (row: Row): string | null => {
    if (row.undone_by !== null) return 'It was undone already.';
    const way = ways?.[row.editor];
    if (row.made !== null) return way?.made === undefined ? 'It made something new: take it away in its own editor.' : null;
    if (row.input === null) return 'How its editor was opened is not known: change it back there.';
    const unkept = row.fields.filter((field) => field.key === null).map((field) => field.label);
    if (unkept.length > 0) return `It changed what is not kept here (${unkept.join(', ')}): change it back in its editor.`;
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
    isNew: row.made !== null,
    fields: row.fields.map(({ label, before, after }) => ({ label, before: before ?? null, after: after ?? null })),
    at: row.at,
    undoes: row.undoes,
    undone: row.undone_by !== null,
    stays: staysOf(row),
  });
  const find = async (person: string, id: string): Promise<Row | undefined> =>
    z.uuid().safeParse(id).success ? ChangeRow.safeParse(rowsOf(await replay('agents/change', { id, person }))[0]).data : undefined;

  const record: Changes['record'] = async (agent, made, undoes) => {
    const id = randomUUID();
    await replay('agents/change-add', { id, connection: agent.id, person: agent.person, agent: agent.name, ...made, undoes: undoes ?? null, at: new Date().toISOString() });
    return id;
  };

  return {
    record,
    list: async (person) =>
      z
        .array(ChangeRow)
        .parse(rowsOf(await replay('agents/changes-of', { person })))
        .map(shown),
    undo: async (agent, id) => {
      const row = await find(agent.person, id);
      if (row === undefined) throw new Error('There is no such change.');
      const stays = staysOf(row);
      if (stays !== null) throw new Error(stays);
      const by = await record(agent, await putBack(agent, row), row.id);
      await replay('agents/change-undone', { id: row.id, by });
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
