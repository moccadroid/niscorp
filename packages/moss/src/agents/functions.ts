import { z } from 'zod';
import type { FunctionDefinition } from '@niscorp/nova';
import type { Changes } from './changes';
import { ownAgentOf } from './connections';
import type { Connections } from './connections';
import type { OAuth } from './oauth';

// What of a session these ask: moss's `FunctionSession` has it.
export type AskingSession = { principal: string | null; actor?: string };

export type FunctionsDeps = { all: readonly string[]; optionsOf: (asked?: readonly string[]) => readonly string[]; oauth: () => OAuth; connections: () => Connections; changes: () => Changes };

const Request = z.looseObject({ request: z.string() });
const Allowed = Request.extend({ options: z.array(z.string()).optional() });
const Connection = z.looseObject({ connection: z.string() });
const Options = Connection.extend({ options: z.array(z.string()) });
const Change = z.looseObject({ change: z.string() });

export const agentFunctions = ({ all, optionsOf, oauth, connections, changes }: FunctionsDeps, session: AskingSession): FunctionDefinition[] => {
  // An agent acts for its person everywhere but here: it neither lets another in nor ends one.
  const person = (): string => {
    if (session.principal === null) throw new Error('Sign in first.');
    if (session.actor !== undefined) throw new Error('Only the person themselves does this.');
    return session.principal;
  };
  return [
    {
      id: 'agents.request',
      description:
        'Who asks to be connected: answers { name, host, goesTo, local } — what the assistant calls itself, the site that vouches for it (empty: none), where the ' +
        'answer goes, and whether that is a program on this computer, which any program there could be. Send { request }, from the page’s address.',
      execute: async (data) => {
        person();
        return oauth().asking(Request.parse(data).request);
      },
    },
    {
      id: 'agents.allow',
      description:
        'Connects the assistant that asks to the person who is signed in: answers { to }, the address the browser goes on to. ' +
        'Send { request, options }: `options` names what the person lets it besides, and is left out for nothing.',
      execute: async (data) => {
        const { request, options } = Allowed.parse(data);
        return oauth().allow(request, person(), optionsOf(options));
      },
    },
    {
      id: 'agents.refuse',
      description: 'Refuses the assistant that asks: answers { to }, the address the browser goes on to, or an empty one: it stays. Send { request }.',
      execute: async (data) => {
        person();
        return oauth().refuse(Request.parse(data).request);
      },
    },
    {
      id: 'agents.connections',
      description: 'The assistants the person has connected, the newest first: each { id, name, host, options, connectedAt, lastUsedAt }.',
      execute: async () => connections().list(person()),
    },
    {
      id: 'agents.disconnect',
      description: 'Ends one of the person’s connected assistants, at once. Send { connection }, its id.',
      execute: async (data) => ({ ended: await connections().revoke(Connection.parse(data).connection, person()) }),
    },
    {
      id: 'agents.options',
      description: 'Says what the person lets one of their connected assistants besides, from now on. Send { connection, options }: all of them, by name.',
      execute: async (data) => {
        const { connection, options } = Options.parse(data);
        return { set: await connections().setOptions(connection, person(), optionsOf(options)) };
      },
    },
    {
      id: 'agents.changes',
      description:
        'What the person’s assistants changed, the newest first: each { id, agent, title, pressed, isNew, fields: [{ label, before, after }], at, undoes, ' +
        'undone, stays } — `stays` says why it cannot be undone, or is null.',
      execute: async () => changes().list(person()),
    },
    {
      id: 'agents.undo',
      description: 'Undoes one change of the person’s assistants through the editor it was made in. Send { change }, its id. Refused in words where it was changed again since.',
      execute: async (data) => changes().undo(ownAgentOf(person(), all), Change.parse(data).change),
    },
  ];
};
