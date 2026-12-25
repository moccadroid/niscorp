import type { Control, Screen } from './screen';

// What a press of a component sends, where the app's kit sends another than its ref and its value.
export type PressOf = (control: { component: string; ref: string; props: Readonly<Record<string, unknown>> }, value: unknown) => { ref: string; payload?: unknown } | undefined;

export type Sent = { canvas: string; event: Record<string, unknown> };

const same = (one: unknown, other: unknown): boolean => JSON.stringify(one) === JSON.stringify(other);

export const labelOf = (control: Control): string => {
  const name = control.props['label'] ?? control.props['title'];
  return typeof name === 'string' && name !== '' ? name : control.component;
};
const label = (control: Control): string => `[${String(control.number)}] ${labelOf(control)}`;

export const rowKey = (control: Pick<Control, 'origin' | 'row'>): string => JSON.stringify([control.origin, control.row?.path]);

// The screen can have changed since it was shown, by somebody else's hand: a number is what the agent saw there, or it is
// refused. A list can have moved under it, so what is in a row is compared with the row as it was shown. `rows`: how the
// rows are that the agent itself changed since.
export const controlNow = (number: number, shown: Screen | undefined, now: Screen, rows: ReadonlyMap<string, string> = new Map()): Control => {
  const meant = shown?.controls.find((control) => control.number === number);
  if (meant === undefined) throw new Error(`There is no control [${String(number)}] on the screen.`);
  const isMeant = (control: Control): boolean =>
    control.canvas === meant.canvas &&
    control.origin === meant.origin &&
    control.component === meant.component &&
    control.ref === meant.ref &&
    control.path === meant.path &&
    // What is bound to nothing is told from its likes by its value: which one it is, or what is chosen.
    (meant.path !== undefined || same(control.props['value'], meant.props['value']));
  const alike = (screen: Screen): Control[] => screen.controls.filter(isMeant);
  const then = alike(shown ?? now);
  const found = alike(now).length === then.length ? alike(now)[then.indexOf(meant)] : undefined;
  const moved = found?.row !== undefined && found.row.said !== (rows.get(rowKey(meant)) ?? meant.row?.said);
  const unsure = found?.row === undefined && then.length > 1 && now.text !== shown?.text;
  if (moved || unsure) throw new Error(`${label(meant)} is in a list that changed since it was shown. Nothing was done with it.`);
  if (found === undefined) throw new Error(`${label(meant)} is no longer on the screen as it was shown. Nothing was done with it.`);
  if (found.disabled) throw new Error(`${label(found)} is off and cannot be used now.`);
  return found;
};

const chosen = (control: Control, value: unknown): unknown => {
  const { choices } = control;
  if (choices === undefined) return value;
  const found = choices.find((choice) => same(choice.value, value)) ?? choices.find((choice) => choice.label === value || String(choice.value) === String(value));
  if (found === undefined) throw new Error(`${label(control)} takes one of its choices, not ${JSON.stringify(value)}.`);
  return found.value;
};

const fitting = (control: Control, given: unknown): unknown => {
  if (control.cut) throw new Error(`${label(control)} has more in it than was shown, and would lose it: the person changes it in the app.`);
  const value = chosen(control, given);
  if (control.choices !== undefined) return value;
  const { current } = control;
  if (typeof current === 'boolean' && typeof value !== 'boolean') throw new Error(`${label(control)} is true or false, not ${JSON.stringify(value)}.`);
  if (typeof current === 'string' && typeof value === 'number') return fitting(control, String(value));
  if (typeof current === 'number' && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  const longest = control.props['maxLength'];
  if (typeof value === 'string' && typeof longest === 'number' && value.length > longest)
    throw new Error(`${label(control)} takes at most ${String(longest)} characters; this has ${String(value.length)}.`);
  return value;
};

const clicked = (control: Control, value: unknown, pressOf: PressOf | undefined): Record<string, unknown> => {
  const { component, ref, props } = control;
  const sent = pressOf?.({ component, ref, props }, value) ?? { ref, ...(value === undefined ? {} : { payload: value }) };
  return { type: 'ui:click', ...sent };
};

const from = (control: Control, event: Record<string, unknown>): Sent => ({
  canvas: control.canvas,
  event: { ...event, ...(control.origin === undefined ? {} : { origin: control.origin }) },
});

export const fillOf = (control: Control, value: unknown, pressOf: PressOf | undefined): Sent => {
  if (!control.takesValue) throw new Error(`${label(control)} takes no value: press it.`);
  const fits = fitting(control, value);
  return from(control, control.path === undefined ? clicked(control, fits, pressOf) : { type: 'ui:model', ref: control.ref, payload: fits });
};

export const pressOfControl = (control: Control, pressOf: PressOf | undefined): Sent => {
  if (control.takesValue) throw new Error(`${label(control)} takes a value: fill it.`);
  return from(control, clicked(control, control.props['value'], pressOf));
};
