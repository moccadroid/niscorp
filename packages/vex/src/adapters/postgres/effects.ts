import type { WriteEffects, WriteOp } from '../../schemas/database.schema.js';

// One row per table and trigger of it. A table with rewrite rules, or with
// partitions or children, which have triggers of their own, is `opaque`.
export const EFFECTS_QUERY = `
  SELECT
    c.relname AS table_name,
    ns.nspname AS namespace,
    c.relhasrules OR c.relhassubclass OR c.relispartition AS opaque,
    c.relhasrules AS rules,
    ARRAY(
      SELECT p.relname::text FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent WHERE i.inhrelid = c.oid
      UNION SELECT k.relname::text FROM pg_inherits i JOIN pg_class k ON k.oid = i.inhrelid WHERE i.inhparent = c.oid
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
  LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND NOT t.tgisinternal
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

const ALL_OPS: readonly WriteOp[] = ['insert', 'update', 'delete'];
// What runs statements a body does not spell out.
const DYNAMIC = new Set(['execute', 'call', 'copy', 'create', 'truncate']);
// `update` after `for`, `key` or `do` locks a row or settles a conflict: it names no table.
const WRITE_TO = /(?<!\b(?:for|key|do)\s+)\b(insert\s+into|update|delete\s+from|merge\s+into)\s+(?:only\s+)?(?:([a-z_][\w$]*)\s*\.\s*)?([a-z_][\w$]*)/g;
const OPS_OF: Record<string, readonly WriteOp[]> = { insert: ['insert', 'update'], update: ['update'], delete: ['delete'], merge: ALL_OPS };

// The tables a body writes, and how. One it cannot read, that runs a statement it does not spell out, or writes a
// table it cannot place (another schema's), writes every table.
const writtenBy = (
  read: { text: string; names: ReadonlySet<string> } | undefined,
  called: ReadonlySet<string>,
  tables: ReadonlySet<string>,
  namespace: string,
): { table: string; ops: WriteOp[] }[] => {
  const everyTable = [...tables].map((table) => ({ table, ops: [...ALL_OPS] }));
  if (read === undefined || [...read.names].some((name) => DYNAMIC.has(name) || called.has(name))) return everyTable;
  const written = new Map<string, Set<WriteOp>>();
  for (const [, keyword, schema, table] of read.text.matchAll(WRITE_TO)) {
    if (keyword === undefined || table === undefined || (schema !== undefined && schema !== namespace.toLowerCase()) || !tables.has(table)) return everyTable;
    const ops = written.get(table) ?? new Set<WriteOp>();
    for (const op of OPS_OF[keyword.split(/\s/)[0] ?? ''] ?? ALL_OPS) ops.add(op);
    written.set(table, ops);
  }
  return [...written].map(([table, ops]) => ({ table, ops: [...ops] }));
};

// The bits of pg_trigger.tgtype.
const FOR_EACH_ROW_BEFORE = 1 | 2;
const OPERATIONS: readonly [WriteOp, number][] = [['insert', 4], ['delete', 8], ['update', 16]];

export const effectsOf = (rows: readonly Record<string, unknown>[], called: ReadonlySet<string>): Record<string, WriteEffects> => {
  const effects: Record<string, WriteEffects> = {};
  const tables = new Set(rows.map((row) => row['table_name'] as string));
  for (const row of rows) {
    const of = (effects[row['table_name'] as string] ??= {
      spreads: OPERATIONS.flatMap(([op]) =>
        row['opaque'] === true || (op === 'update' && row['passes_updates_on'] === true) || (op === 'delete' && row['passes_deletes_on'] === true) ? [op] : [],
      ),
      rewrites: { insert: [], update: [] },
      loose: row['loose'] as string[],
      // A rewrite rule can write anything.
      triggered: row['rules'] === true ? OPERATIONS.flatMap(([on]) => [...tables].map((table) => ({ on, table, ops: [...ALL_OPS] }))) : [],
      sharesRowsWith: row['shares_rows_with'] as string[],
    });
    if (row['trigger_type'] === null) continue;
    const type = Number(row['trigger_type']);
    const fires = OPERATIONS.flatMap(([op, bit]) => ((type & bit) === 0 ? [] : [op]));
    const read = readBody(row['trigger_language'], String(row['trigger_body']));
    if (read === undefined || [...read.names].some((name) => WRITING.has(name) || called.has(name))) of.spreads.push(...fires);
    const written = writtenBy(read, called, tables, String(row['namespace']));
    (of.triggered ??= []).push(...fires.flatMap((on) => written.map(({ table, ops }) => ({ on, table, ops }))));
    if ((type & FOR_EACH_ROW_BEFORE) !== FOR_EACH_ROW_BEFORE) continue;
    const columns = row['columns'] as string[];
    const whole = read === undefined || WHOLE_ROW.test(read.text.replace(/\breturn\s+(new|old|null)\s*;/g, ' '));
    const changed = whole ? columns : columns.filter((column) => read.names.has(column.toLowerCase()));
    if (fires.includes('insert')) of.rewrites.insert.push(...changed);
    if (fires.includes('update')) of.rewrites.update.push(...changed);
  }
  return effects;
};
