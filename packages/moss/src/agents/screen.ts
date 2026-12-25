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
};

export type Screen = { text: string; controls: readonly Control[] };

const LONGEST_PROP = 300;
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

const said = (value: unknown): string => {
  const text = JSON.stringify(value) ?? '';
  return text.length > LONGEST_PROP ? `${text.slice(0, LONGEST_PROP)}…` : text;
};

const isSaid = (value: unknown): boolean => value !== undefined && value !== null && value !== '' && value !== false && typeof value !== 'function';

const nameOf = (props: Readonly<Record<string, unknown>>): string | undefined => NAMES.find((name) => typeof props[name] === 'string' && props[name] !== '');

type Reading = { canvas: string; origin: string | undefined; depth: number; dataOf: (origin: string) => unknown; lines: string[]; controls: Control[]; hidden: readonly string[] };

const controlOf = (node: RenderComponentNode, reading: Reading): Control | undefined => {
  const { props, model } = node;
  const ref = model?.ref ?? node.ref;
  if (ref === undefined) return undefined;
  const on = ON.find((name) => typeof props[name] === 'boolean');
  const choices = choicesIn(props['options']);
  const bound = model === undefined || reading.origin === undefined ? undefined : at(reading.dataOf(reading.origin), model.path);
  return {
    number: reading.controls.length + 1,
    canvas: reading.canvas,
    origin: reading.origin,
    component: node.name,
    props,
    ref,
    path: model?.path,
    takesValue: model !== undefined || on !== undefined || choices !== undefined,
    current: bound ?? (on === undefined ? props['value'] : props[on]),
    choices,
    disabled: props['disabled'] === true || props['readOnly'] === true,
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
    ...(control?.takesValue === true ? [`= ${said(control.current ?? null)}`] : []),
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
  const line = lineOf(node, control, reading.hidden);
  if (line !== undefined) say(line);
  const inside = line === undefined ? reading : { ...reading, depth: reading.depth + 1 };
  for (const child of node.children) readNode(child, inside);
};

// `hidden`: props that say how a component looks, which the app’s kit has and no agent needs.
export const readScreen = (shell: Shell, hidden: readonly string[] = []): Screen => {
  const lines: string[] = [];
  const controls: Control[] = [];
  const dataOf = (origin: string): unknown => shell.getRuntime(origin)?.getData();
  // The frame places the canvases, and is drawn for what it binds.
  shell.flattenRenderTree(shell.getShellRenderTree());
  for (const [canvas, state] of Object.entries(shell.getState().canvases)) {
    if (state.stack.length === 0) continue;
    lines.push(`— ${canvas}: ${state.active?.definitionId ?? ''}`);
    const reading: Reading = { canvas, origin: state.active?.id, depth: 0, dataOf, lines, controls, hidden };
    for (const node of canvasTreeOf(shell, canvas)) readNode(node, reading);
  }
  return { text: lines.join('\n'), controls };
};
