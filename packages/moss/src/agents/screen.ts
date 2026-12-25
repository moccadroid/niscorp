import { ACTION_SLOT_NAME, CANVAS_SLOT_NAME, canvasTreeOf, isHeadNode } from '@niscorp/nova';
import type { RenderComponentNode, RenderNode, Shell } from '@niscorp/nova';
import { isRecord } from '@niscorp/nova/reflect';

export type Choice = { value: unknown; label: string };

export type Control = {
  number: number;
  canvas: string;
  origin: string | undefined;
  component: string;
  props: Readonly<Record<string, unknown>>;
  ref: string;
  // What it is bound to in the action's data. A control bound to nothing sends a click.
  path: string | undefined;
  takesValue: boolean;
  current: unknown;
  choices: readonly Choice[] | undefined;
  disabled: boolean;
  // A password: said to be there, never what it is.
  secret: boolean;
  // Its value was too long to be shown whole.
  cut: boolean;
  // The row of a list it is in, by its place in the data and by what the row is.
  row: { path: string; said: string } | undefined;
};

// `pictures`: every address the screen itself shows, with its query and without, and none that was typed into it.
export type Screen = { text: string; controls: readonly Control[]; pictures: ReadonlySet<string> };

const LONGEST_PROP = 300;
const LONGEST_VALUE = 20_000;
const NAMES = ['label', 'title', 'text', 'heading', 'name'];
const ON = ['on', 'checked'];

const at = (data: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((into, key) => (Array.isArray(into) ? into[Number(key)] : isRecord(into) && Object.hasOwn(into, key) ? into[key] : undefined), data);

const choicesIn = (options: unknown): Choice[] | undefined => {
  if (!Array.isArray(options)) return undefined;
  const choices = options.flatMap((option: unknown): Choice[] => {
    if (typeof option === 'string' || typeof option === 'number') return [{ value: option, label: String(option) }];
    if (!isRecord(option) || !Object.hasOwn(option, 'value')) return [];
    const label = option['label'];
    return [{ value: option['value'], label: typeof label === 'string' ? label : String(option['value']) }];
  });
  return choices;
};

const said = (value: unknown, longest = LONGEST_PROP): string => {
  const text = JSON.stringify(value) ?? '';
  return text.length > longest ? `${text.slice(0, longest)}…` : text;
};

const valueLine = (control: Control): string => {
  if (control.secret) return '= (not shown)';
  return `= ${said(control.current ?? null, LONGEST_VALUE)}${control.cut ? ' (cut: too long to change here)' : ''}`;
};

const rowOf = (data: unknown, path: string | undefined): Control['row'] => {
  const row = /^(.*\.\d+)(\.|$)/.exec(path ?? '')?.[1];
  if (row === undefined) return undefined;
  // Without the lists inside it, each row of which is a row of its own.
  const said = at(data, row);
  return { path: row, said: JSON.stringify(isRecord(said) ? Object.fromEntries(Object.entries(said).filter(([, value]) => !Array.isArray(value))) : said) ?? '' };
};

const textsIn = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(textsIn);
  return isRecord(value) ? Object.values(value).flatMap(textsIn) : [];
};

const isSaid = (value: unknown): boolean => value !== undefined && value !== null && value !== '' && value !== false && typeof value !== 'function';

const nameOf = (props: Readonly<Record<string, unknown>>): string | undefined => NAMES.find((name) => typeof props[name] === 'string' && props[name] !== '');

type Reading = {
  canvas: string;
  origin: string | undefined;
  depth: number;
  dataOf: (origin: string) => unknown;
  lines: string[];
  controls: Control[];
  pictures: Set<string>;
  hidden: readonly string[];
};

const controlOf = (node: RenderComponentNode, reading: Reading): Control | undefined => {
  const { props, model } = node;
  const ref = model?.ref ?? node.ref;
  if (ref === undefined) return undefined;
  const on = ON.find((name) => typeof props[name] === 'boolean');
  const choices = choicesIn(props['options']);
  const data = model === undefined || reading.origin === undefined ? undefined : reading.dataOf(reading.origin);
  const current = (model === undefined ? undefined : at(data, model.path)) ?? (on === undefined ? props['value'] : props[on]);
  const secret = props['type'] === 'password' || node.name === 'Password';
  return {
    number: reading.controls.length + 1,
    canvas: reading.canvas,
    origin: reading.origin,
    component: node.name,
    props,
    ref,
    path: model?.path,
    takesValue: model !== undefined || on !== undefined || choices !== undefined,
    current,
    choices,
    disabled: props['disabled'] === true || props['readOnly'] === true,
    secret,
    cut: (JSON.stringify(current) ?? '').length > LONGEST_VALUE,
    row: rowOf(data, model?.path),
  };
};

const choicesLine = (choices: readonly Choice[]): string =>
  `choices: ${choices.length === 0 ? 'none' : choices.map(({ value, label }) => (value === label ? said(value) : `${said(value)} ${label}`)).join(' | ')}`;

const lineOf = (node: RenderComponentNode, control: Control | undefined, hidden: readonly string[]): string | undefined => {
  const { props } = node;
  const name = nameOf(props);
  const left = new Set([...hidden, name, 'disabled', ...(control?.takesValue === true ? ['value', 'options', ...ON] : [])]);
  const rest = Object.entries(props).filter(([key, value]) => !left.has(key) && isSaid(value));
  if (control === undefined && name === undefined && rest.length === 0) return undefined;
  return [
    ...(control === undefined ? [] : [`[${String(control.number)}]`]),
    node.name,
    ...(name === undefined ? [] : [said(props[name])]),
    ...(control?.takesValue === true ? [valueLine(control)] : []),
    ...(control?.choices === undefined ? [] : [choicesLine(control.choices)]),
    ...(control?.disabled === true ? ['(off)'] : []),
    ...rest.map(([key, value]) => `${key}=${said(value)}`),
  ].join(' ');
};

const readNode = (node: RenderNode, reading: Reading): void => {
  const say = (line: string): void => {
    reading.lines.push(`${'  '.repeat(reading.depth)}${line}`);
  };
  if (node.type === 'text') {
    if (node.value.trim() !== '') say(node.value.trim());
    return;
  }
  if (node.type === 'fragment') {
    for (const child of node.children) readNode(child, reading);
    return;
  }
  if (node.type === 'error') {
    say(`!! ${node.code}: ${node.message}`);
    return;
  }
  // Every canvas is read on its own.
  if (node.name === CANVAS_SLOT_NAME || isHeadNode(node)) return;
  if (node.name === ACTION_SLOT_NAME) {
    const instance = node.props['instanceId'];
    const inside = typeof instance === 'string' ? { ...reading, origin: instance } : reading;
    for (const child of node.children) readNode(child, inside);
    return;
  }
  const control = controlOf(node, reading);
  if (control !== undefined) reading.controls.push(control);
  const shown = Object.entries(node.props).filter(([prop]) => control?.takesValue !== true || prop !== 'value');
  for (const text of shown.flatMap(([, value]) => textsIn(value))) reading.pictures.add(text).add(text.split('?')[0] ?? '');
  const line = lineOf(node, control, reading.hidden);
  if (line !== undefined) say(line);
  const inside = line === undefined ? reading : { ...reading, depth: reading.depth + 1 };
  for (const child of node.children) readNode(child, inside);
};

// `hidden`: props that say how a component looks, which the app’s kit has and no agent needs.
export const readScreen = (shell: Shell, hidden: readonly string[] = []): Screen => {
  const lines: string[] = [];
  const controls: Control[] = [];
  const pictures = new Set<string>();
  const dataOf = (origin: string): unknown => shell.getRuntime(origin)?.getData();
  // The frame places the canvases, and is drawn for what it binds.
  shell.flattenRenderTree(shell.getShellRenderTree());
  for (const [canvas, state] of Object.entries(shell.getState().canvases)) {
    if (state.stack.length === 0) continue;
    lines.push(`— ${canvas}: ${state.active?.definitionId ?? ''}`);
    const reading: Reading = { canvas, origin: state.active?.id, depth: 0, dataOf, lines, controls, pictures, hidden };
    for (const node of canvasTreeOf(shell, canvas)) readNode(node, reading);
  }
  return { text: lines.join('\n'), controls, pictures };
};
