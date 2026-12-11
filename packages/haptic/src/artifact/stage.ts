import { resolveAddress, selectHtml } from '../web/html.js';
import type { HttpSource } from '../web/source.js';
import { fold } from './fold.js';
import { pictureAddress } from './picture.js';
import type { FieldRule, LinkStage, RecordStage, Where } from './schema.js';

export type FieldValue = string | null | string[];
export type ExtractedRecord = {
  sourceUrl: string;
  text: string;
  attributes: Record<string, string>;
  fields: Record<string, FieldValue>;
};

const valueIn = (record: ExtractedRecord, place: string): string =>
  fold(
    place === 'text'
      ? record.text
      : [record.fields[place]]
          .flat()
          .filter((value) => value != null)
          .join(' '),
  );

// The stage's where test: kept when the field (or the record's text) contains the phrase, both folded.
export const passes = (record: ExtractedRecord, where: Where | null): boolean =>
  !where || valueIn(record, where.in).includes(fold(where.contains));

// What a record stage did with the elements its selector matched on one page.
export type RecordTally = {
  selected: number;
  // Elements left out because this required field had no value (the first such field counts).
  missing: Record<string, number>;
  failedWhere: number;
  duplicates: number;
  // Elements not read because the limit was reached.
  pastLimit: number;
};

export const emptyTally = (): RecordTally => ({
  selected: 0,
  missing: {},
  failedWhere: 0,
  duplicates: 0,
  pastLimit: 0,
});

const rulesOf = (fields: Record<string, FieldRule>) =>
  Object.fromEntries(
    Object.entries(fields).map(([name, { selector, attribute, closest }]) => [
      name,
      { selector, attribute, ...(closest ? { closest } : {}) },
    ]),
  );

// The records one page yields: required fields, then where, then the limit. Values are cleaned the way the program
// sees them: text with whitespace collapsed, addresses resolved; one value per field unless it collects a list.
// A picture is read for every selected element first: an address two of them give is no one's picture.
// A record whose every field but its pictures equals an earlier record's is the same item again (one link behind its
// text, its image and its file name) and is left out.
export const readRecords = (
  source: HttpSource,
  stage: RecordStage,
  signal: AbortSignal,
  tally: RecordTally = emptyTally(),
): ExtractedRecord[] => {
  const selection = selectHtml(source, stage.selector, rulesOf(stage.fields), signal);
  tally.selected += selection.items.length;
  const clean = (value: string | null, rule: FieldRule): string | null => {
    if (value === null) return null;
    if (rule.attribute === 'href')
      return resolveAddress(value, selection.baseUrl, selection.encoding);
    return value.replace(/\s+/g, ' ').trim() || null;
  };
  const pictureRules = Object.entries(stage.fields).filter(([, rule]) => rule.picture);
  const pictures = selection.items.map((item) =>
    Object.fromEntries(
      pictureRules.map(([name, rule]) => [
        name,
        pictureAddress(item.fields[name]?.[0], rule.attribute ?? '', (address) =>
          resolveAddress(address, selection.baseUrl, selection.encoding),
        ),
      ]),
    ),
  );
  const shown = new Map<string, number>();
  for (const address of pictures.flatMap((p) => [...new Set(Object.values(p))]))
    if (address) shown.set(address, (shown.get(address) ?? 0) + 1);
  const records: ExtractedRecord[] = [];
  const seen = new Set<string>();
  for (const [index, item] of selection.items.entries()) {
    if (stage.limit && records.length >= stage.limit) {
      tally.pastLimit += selection.items.length - index;
      break;
    }
    const empty = stage.required.find(
      (name) => !(item.fields[name] ?? []).some((value) => value && value.trim()),
    );
    if (empty !== undefined) {
      tally.missing[empty] = (tally.missing[empty] ?? 0) + 1;
      continue;
    }
    const fields: Record<string, FieldValue> = {};
    for (const [name, rule] of Object.entries(stage.fields)) {
      if (rule.picture) {
        const address = pictures[index]?.[name] ?? null;
        fields[name] = address && shown.get(address) === 1 ? address : null;
        continue;
      }
      const found = (item.fields[name] ?? []).map((value) => clean(value, rule));
      fields[name] = rule.list
        ? found.filter((value): value is string => value !== null)
        : (found[0] ?? null);
    }
    const record = { sourceUrl: source.url, text: item.text, attributes: item.attributes, fields };
    const same = JSON.stringify(
      Object.entries(fields).filter(([name]) => !stage.fields[name]?.picture),
    );
    if (!passes(record, stage.where)) {
      tally.failedWhere++;
      continue;
    }
    if (seen.has(same)) {
      tally.duplicates++;
      continue;
    }
    seen.add(same);
    records.push(record);
  }
  return records;
};

// The addresses a link stage leads to on one page: the first link of each record, resolved, fragments removed when
// the policy says so, without addresses already visited or already chosen, up to `room`.
export const readLinks = (
  source: HttpSource,
  stage: LinkStage,
  options: { visited: ReadonlySet<string>; room: number; stripFragments: boolean },
  signal: AbortSignal,
  tally: { selected: number } = { selected: 0 },
): string[] => {
  const selection = selectHtml(
    source,
    stage.selector,
    { link: { selector: stage.link.selector, attribute: stage.link.attribute } },
    signal,
  );
  tally.selected += selection.items.length;
  const out: string[] = [];
  for (const item of selection.items) {
    if (out.length >= options.room) break;
    const raw = (item.fields.link ?? []).find((value): value is string => Boolean(value));
    if (!raw) continue;
    const resolved = resolveAddress(raw, selection.baseUrl, selection.encoding);
    if (!resolved) continue;
    const address = options.stripFragments ? resolved.replace(/#.*$/, '') : resolved;
    if (!options.visited.has(address) && !out.includes(address)) out.push(address);
  }
  return out;
};
