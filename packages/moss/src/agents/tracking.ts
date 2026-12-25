import { labelOf } from './controls';
import type { Control, Screen } from './screen';

// `key` is null for what cannot be found again and put back: a photo chosen on a page of its own shows on its button
// alone, and a row of a list can be another row by then.
// `said`: a choice by its words, where its value is not them.
export type ChangedField = { key: string | null; label: string; before: unknown; after: unknown; said?: { before: unknown; after: unknown } };

export type Field = { key: string; label: string; value: unknown; kept: 'whole' | 'said' | 'not'; choices: Control['choices'] };

// What an agent changed on the screen and has not saved: by the action's instance, then by the field.
type Changing = { label: string; path: string | undefined; ref: string; before: unknown; last: unknown; kept: Field['kept']; choices: Field['choices'] };
export type Touched = Map<string, Map<string, Changing>>;

export const same = (one: unknown, other: unknown): boolean => JSON.stringify(one ?? null) === JSON.stringify(other ?? null);

const SHOWN_ON_A_BUTTON = ['label', 'picture', 'src', 'value'];

const keptOf = (control: Control): Field['kept'] => {
  if (!control.takesValue || control.secret) return 'not';
  return control.row === undefined ? 'whole' : 'said';
};

const keyed = (screen: Screen, origin: string): { control: Control; field: Field }[] => {
  const met = new Map<string, number>();
  return screen.controls
    .filter((control) => control.origin === origin)
    .map((control) => {
      // Which of several switches it is, is its value.
      const which = control.takesValue && control.path === undefined && control.choices === undefined ? [control.props['value'] ?? null] : [];
      const base = JSON.stringify([control.component, control.path ?? control.ref, ...which]);
      const nth = met.get(base) ?? 0;
      met.set(base, nth + 1);
      const value = control.takesValue ? control.current : Object.fromEntries(SHOWN_ON_A_BUTTON.map((prop) => [prop, control.props[prop] ?? null]));
      return { control, field: { key: `${base}#${String(nth)}`, label: labelOf(control), value, kept: keptOf(control), choices: control.choices } };
    });
};

export const fieldsOf = (screen: Screen, origin: string): Field[] => keyed(screen, origin).map(({ field }) => field);
export const controlAt = (screen: Screen, origin: string, key: string | null): Control | undefined => keyed(screen, origin).find(({ field }) => field.key === key)?.control;
export const fieldOf = (screen: Screen, control: Control): Field | undefined =>
  control.origin === undefined ? undefined : keyed(screen, control.origin).find((one) => one.control.number === control.number)?.field;

const wordsOf = (choices: Field['choices'], value: unknown): unknown => choices?.find((choice) => same(choice.value, value))?.label ?? value ?? null;

type Kept = Pick<Field, 'key' | 'label' | 'kept' | 'choices'>;
export const changedField = ({ key, label, kept, choices }: Kept, before: unknown, after: unknown): ChangedField => {
  if (kept === 'not') return { key: null, label, before: null, after: null };
  const said = choices === undefined ? {} : { said: { before: wordsOf(choices, before), after: wordsOf(choices, after) } };
  return { key: kept === 'whole' ? key : null, label, before: before ?? null, after: after ?? null, ...said };
};

// What each action showed when it was last on the screen: a page of its own covers the editor it was opened from.
export type Seen = Map<string, readonly Field[]>;
export const see = (seen: Seen, screen: Screen): void => {
  for (const origin of originsOf(screen)) seen.set(origin, fieldsOf(screen, origin));
};
const originsOf = (screen: Screen): Set<string> => new Set(screen.controls.flatMap(({ origin }) => (origin === undefined ? [] : [origin])));

// What is different on the screen after something the agent did, and not what somebody else changed in between.
// `filled`: the field it filled in, which can well be as it was again.
export const track = (touched: Touched, seen: Seen, before: Screen, after: Screen, left: ReadonlySet<string>, filled: string | undefined): void => {
  const there = originsOf(before);
  for (const origin of originsOf(after)) {
    if (left.has(origin)) continue;
    const covered = !there.has(origin);
    const was = new Map((covered ? (seen.get(origin) ?? []) : fieldsOf(before, origin)).map((field) => [field.key, field.value]));
    const known: Map<string, Changing> = touched.get(origin) ?? new Map<string, Changing>();
    for (const { control, field } of keyed(after, origin)) {
      if (!was.has(field.key) || same(was.get(field.key), field.value)) continue;
      const earlier = known.get(field.key);
      // Filled in, and gone: it is left as it was filled in, so the next press says so (`lostOf`).
      if (earlier !== undefined && field.key !== filled && (covered || same(field.value, earlier.before))) continue;
      known.set(field.key, {
        label: field.label,
        path: control.path,
        ref: control.ref,
        before: earlier === undefined ? was.get(field.key) : earlier.before,
        last: field.value,
        // Under a page of its own somebody else can have changed it as well: it is told, and not put back.
        kept: covered ? 'not' : field.kept,
        choices: field.choices,
      });
    }
    if (known.size > 0) touched.set(origin, known);
  }
};

// Where what the agent filled in is not on the screen any more: another write read the editor's row again under it.
export const lostOf = (touched: Touched, now: Screen, origin: string): { key: string; label: string; value: unknown } | undefined => {
  const shown = new Map(fieldsOf(now, origin).map((field) => [field.key, field.value]));
  const lost = [...(touched.get(origin) ?? [])].find(([key, { kept, last }]) => kept !== 'not' && shown.has(key) && !same(shown.get(key), last));
  return lost === undefined ? undefined : { key: lost[0], label: lost[1].label, value: shown.get(lost[0]) };
};

const asNumber = (value: unknown): number | undefined => {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(number) ? number : undefined;
};
// The same as somebody reads it: an app keeps 150 for "150", and "Basic" for "Basic ".
export const alike = (one: unknown, other: unknown): boolean => {
  if (same(one ?? '', other ?? '')) return true;
  const number = asNumber(one);
  if (number !== undefined && number === asNumber(other)) return true;
  return typeof one === 'string' && typeof other === 'string' && one.trim() === other.trim();
};

const LONGEST_NAME = 80;
export const thingOf = (screen: Screen, origin: string): string => {
  const first = screen.controls.find((control) => control.origin === origin && control.takesValue && !control.secret && control.choices === undefined && typeof control.current === 'string');
  return typeof first?.current === 'string' ? first.current.slice(0, LONGEST_NAME) : '';
};
