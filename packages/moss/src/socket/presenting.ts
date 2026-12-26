import type { Connection } from './socket';

export type Presented = { token: string; principal: string };

export type Presenting = {
  set: (connection: Connection, presented: Presented) => void;
  delete: (connection: Connection) => Presented | undefined;
  of: (connection: Connection) => Presented | undefined;
  by: (token: string) => readonly Connection[];
  presented: (token: string) => boolean;
  tokens: () => string[];
  tokensOf: (principal: string) => string[];
};

// Which connections present which token, found from either end. Only `set` and `delete` write, and each writes both ends:
// a connection missing under its token would stay open after its session ended.
export const createPresenting = (): Presenting => {
  const presentedBy = new Map<Connection, Presented>();
  const connectionsOf = new Map<string, Set<Connection>>();

  const remove = (connection: Connection): Presented | undefined => {
    const presented = presentedBy.get(connection);
    if (presented === undefined) return undefined;
    presentedBy.delete(connection);
    const others = connectionsOf.get(presented.token);
    others?.delete(connection);
    if (others?.size === 0) connectionsOf.delete(presented.token);
    return presented;
  };

  return {
    set: (connection, presented) => {
      remove(connection);
      presentedBy.set(connection, presented);
      connectionsOf.set(presented.token, (connectionsOf.get(presented.token) ?? new Set<Connection>()).add(connection));
    },
    delete: remove,
    of: (connection) => presentedBy.get(connection),
    by: (token) => [...(connectionsOf.get(token) ?? [])],
    presented: (token) => connectionsOf.has(token),
    tokens: () => [...connectionsOf.keys()],
    tokensOf: (principal) => [...new Set([...presentedBy.values()].flatMap((presented) => (presented.principal === principal ? [presented.token] : [])))],
  };
};
