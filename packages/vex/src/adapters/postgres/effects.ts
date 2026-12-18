import type { WriteEffects, WriteOp } from '../../schemas/database.schema.js';
import { CHANGE_TRIGGERS } from './changes.js';

const CHANGE_TRIGGER_NAMES = CHANGE_TRIGGERS.map((name) => `'${name}'`).join(', ');

// One row per table and trigger of it. A table with rewrite rules, or with
// partitions or children, which have triggers of their own, is `opaque`.
export const EFFECTS_QUERY = `
  SELECT
    c.relname AS table_name,
    c.relhasrules OR c.relhassubclass OR c.relispartition AS opaque,
    (SELECT count(*) FROM pg_trigger k WHERE k.tgrelid = c.oid AND k.tgname IN (${CHANGE_TRIGGER_NAMES}) AND k.tgenabled IN ('O', 'A')) = ${CHANGE_TRIGGERS.length} AS told,
    ARRAY(
      WITH RECURSIVE
        up (oid) AS (SELECT inhparent FROM pg_inherits WHERE inhrelid = c.oid UNION SELECT i.inhparent FROM pg_inherits i JOIN up ON i.inhrelid = up.oid),
        down (oid) AS (SELECT inhrelid FROM pg_inherits WHERE inhparent = c.oid UNION SELECT i.inhrelid FROM pg_inherits i JOIN down ON i.inhparent = down.oid)
      SELECT relname::text FROM pg_class WHERE oid IN (SELECT oid FROM up UNION SELECT oid FROM down)
    ) AS shares_rows_with,
    EXISTS (SELECT 1 FROM pg_constraint k WHERE k.contype = 'f' AND k.confrelid = c.oid AND k.confupdtype NOT IN ('a', 'r')) AS passes_updates_on,
    EXISTS (SELECT 1 FROM pg_constraint k WHERE k.contype = 'f' AND k.confrelid = c.oid AND k.confdeltype NOT IN ('a', 'r')) AS passes_deletes_on,
    ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
    ARRAY(
      SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND EXISTS (
        SELECT 1 FROM pg_collation co WHERE NOT co.collisdeterministic AND (co.oid = a.attcollation OR co.oid IN (
          SELECT collated FROM pg_index i, unnest(i.indkey::int2[], i.indcollation::oid[]) AS part (attnum, collated) WHERE i.indrelid = c.oid AND part.attnum = a.attnum
        ))
      )
    ) AS loose,
    t.tgtype AS trigger_type,
    l.lanname AS trigger_language,
    p.prosrc AS trigger_body
  FROM pg_class c
  JOIN pg_namespace ns ON ns.oid = c.relnamespace
  LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgname NOT IN (${CHANGE_TRIGGER_NAMES})
  LEFT JOIN pg_proc p ON p.oid = t.tgfoid
  LEFT JOIN pg_language l ON l.oid = p.prolang
  WHERE ns.nspname = $1 AND c.relkind IN ('r', 'p')
`;

// What of the app's own can do something when it is named: a view can call a function.
export const CALLED_QUERY = `
  SELECT proname::text AS name FROM pg_proc WHERE pronamespace <> 'pg_catalog'::regnamespace
  UNION SELECT relname::text FROM pg_class WHERE relkind IN ('v', 'm') AND relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
`;

const WRITING = new Set(['insert', 'update', 'delete', 'merge', 'truncate', 'copy', 'execute', 'call', 'do', 'create']);
const COMMENT_OR_TEXT = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g;
// A body is read only where a name, a text and a comment can be told apart for
// certain: no letter beyond ASCII, quoted name, escaped quote, dollar-quoted
// text or comment inside a comment.
const UNREADABLE = /[^\x20-\x7e\t\n]|"|\\'|\$\w*\$|\/\*(?:(?!\*\/)[\s\S])*\/\*/;
// The row itself, not a column of it: handed over, taken whole, or another given back.
const WHOLE_ROW = /\b(new|old)\b(?!\s*\.\s*[a-z_])|\breturn\b/;

// `undefined`: it is not known what the body does.
const readBody = (language: unknown, body: string): { text: string; names: ReadonlySet<string> } | undefined => {
  const lines = body.replaceAll('\r\n', '\n');
  if (language !== 'plpgsql' || UNREADABLE.test(lines)) return undefined;
  const text = lines.replace(COMMENT_OR_TEXT, ' ').toLowerCase();
  return { text, names: new Set(text.match(/[a-z_][\w$]*/g)) };
};

// The table right after each word that writes it, with the writes it makes there: a merge may insert, update and delete,
// and an insert that meets a conflict may update.
const TARGET = /\b(insert\s+into|update|delete\s+from|merge\s+into|truncate(?:\s+table)?)\s+(?:only\s+)?(?:[a-z_][\w$]*\s*\.\s*)?([a-z_][\w$]*)/g;
const WRITES: Record<string, WriteOp[]> = { insert: ['insert'], update: ['update'], delete: ['delete'], merge: ['insert', 'update', 'delete'], truncate: [] };
// Words that write somewhere the body does not name. `do` begins a block of its own, unless it answers a conflict.
const UNNAMED = /\b(copy|execute|create)\b|\bdo\b(?!\s+(update|nothing)\b)/;

// The tables a body writes, each with the writes it makes there; 'unknown' where it may write where it does not name.
const namedBy = (read: ReturnType<typeof readBody>, called: ReadonlySet<string>, tables: ReadonlyMap<string, string>): { table: string; writes: WriteOp[] }[] | 'unknown' => {
  if (read === undefined || UNNAMED.test(read.text) || [...read.names].some((name) => called.has(name))) return 'unknown';
  return read.text.split(';').flatMap((statement) => {
    const upserts = /\bdo\s+update\b/.test(statement);
    return [...statement.matchAll(TARGET)].flatMap(([, word = '', name = '']) => {
      const table = tables.get(name);
      const kind = word.split(/\s/)[0] ?? '';
      if (table === undefined) return [];
      return [{ table, writes: kind === 'insert' && upserts ? ['insert', 'update'] : (WRITES[kind] ?? []) }];
    });
  });
};

// The bits of pg_trigger.tgtype.
const FOR_EACH_ROW_BEFORE = 1 | 2;
const OPERATIONS: readonly [WriteOp, number][] = [['insert', 4], ['delete', 8], ['update', 16]];

export const effectsOf = (rows: readonly Record<string, unknown>[], called: ReadonlySet<string>): Record<string, WriteEffects> => {
  const effects: Record<string, WriteEffects> = {};
  const tables = new Map(rows.map((row) => [String(row['table_name']).toLowerCase(), String(row['table_name'])]));
  for (const row of rows) {
    const of = (effects[row['table_name'] as string] ??= {
      spreads: OPERATIONS.flatMap(([op]) =>
        row['opaque'] === true || (op === 'update' && row['passes_updates_on'] === true) || (op === 'delete' && row['passes_deletes_on'] === true) ? [op] : [],
      ),
      rewrites: { insert: [], update: [] },
      loose: row['loose'] as string[],
      told: row['told'] === true,
      sharesRowsWith: row['shares_rows_with'] as string[],
      triggers: {},
    });
    if (row['trigger_type'] === null) continue;
    const type = Number(row['trigger_type']);
    const fires = OPERATIONS.flatMap(([op, bit]) => ((type & bit) === 0 ? [] : [op]));
    const read = readBody(row['trigger_language'], String(row['trigger_body']));
    if (read === undefined || [...read.names].some((name) => WRITING.has(name) || called.has(name))) of.spreads.push(...fires);
    const named = namedBy(read, called, tables);
    const triggers = (of.triggers ??= {});
    for (const op of fires) {
      const known = triggers[op];
      if (known === 'unknown' || (named !== 'unknown' && named.length === 0)) continue;
      triggers[op] = named === 'unknown' ? named : [...(known ?? []), ...named];
    }
    if ((type & FOR_EACH_ROW_BEFORE) !== FOR_EACH_ROW_BEFORE) continue;
    const columns = row['columns'] as string[];
    const whole = read === undefined || WHOLE_ROW.test(read.text.replace(/\breturn\s+(new|old|null)\s*;/g, ' '));
    const changed = whole ? columns : columns.filter((column) => read.names.has(column.toLowerCase()));
    if (fires.includes('insert')) of.rewrites.insert.push(...changed);
    if (fires.includes('update')) of.rewrites.update.push(...changed);
  }
  return effects;
};
