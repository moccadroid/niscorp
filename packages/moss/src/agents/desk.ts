import { shellIdle } from '@niscorp/nova';
import type { ActionDefinition, Shell } from '@niscorp/nova';
import type { FeatureSeams, OpenShell } from '../feature';
import type { Agent, InnerTokens } from './connections';
import { controlNow, fillOf, labelOf, pressOfControl } from './controls';
import type { PressOf, Sent } from './controls';
import { offeredWrites } from './reads';
import { readScreen } from './screen';
import type { Control, Screen } from './screen';

const IDLE_MS = 20_000;
const SEAT_KEPT_MS = 60 * 60_000;

// `key` is null for what is no field: a photo chosen on a page of its own shows on its button alone.
export type ChangedField = { key: string | null; label: string; before: unknown; after: unknown };

export type Made = {
  editor: string;
  title: string;
  thing: string;
  pressed: string;
  // Null: the app opened it, and with what is not known.
  input: Record<string, unknown> | null;
  fields: readonly ChangedField[];
  made: string | null;
};

export type UndoWays = {
  // How a new thing is found again, and what is pressed to take it away: `id`, a path in the editor's data; `input`, what the
  // editor (or `editor`, where another one changes it) is opened with.
  made?: { id: string; input: string; press: readonly string[]; editor?: string };
  // What is pressed to take a press back, by the label pressed.
  press?: Readonly<Record<string, readonly string[]>>;
};

export type DeskConfig = {
  canvas: string | undefined;
  with: readonly string[] | undefined;
  hiddenProps: readonly string[] | undefined;
  pressOf: PressOf | undefined;
  asks: readonly string[] | undefined;
  undo: Readonly<Record<string, UndoWays>> | undefined;
};

export type DeskDeps = DeskConfig &
  Pick<FeatureSeams, 'openShell' | 'wireOf' | 'resolveIdentity' | 'grantedActionIds' | 'actions'> & {
    inner: InnerTokens;
    record: (agent: Agent, made: Made) => Promise<void>;
  };

export type Desk = {
  editorsOf: (agent: Agent) => Promise<ActionDefinition[]>;
  show: (agent: Agent) => Promise<string>;
  open: (agent: Agent, editor: string, input: Record<string, unknown>) => Promise<string>;
  fill: (agent: Agent, values: readonly { control: number; value: unknown }[]) => Promise<string>;
  press: (agent: Agent, control: number) => Promise<string>;
  shows: (agent: Agent, words: string) => boolean;
  putBack: (agent: Agent, change: Made) => Promise<Made>;
};

type EndpointEvent = Parameters<Parameters<Shell['onEndpoint']>[0]>[0];

type Field = { key: string; label: string; value: unknown; takesValue: boolean };
// One agent's shell is one screen: what is asked of it is done in turn.
type Seat = { shown: Screen | undefined; turn: Promise<unknown>; at: number; first: Map<string, readonly Field[]>; inputs: Map<string, Record<string, unknown>> };
type Work = { seat: Seat; open: OpenShell; agent: Agent };
type Ran = { name: string; ok: boolean; status: number; wrote: boolean };

const same = (one: unknown, other: unknown): boolean => JSON.stringify(one ?? null) === JSON.stringify(other ?? null);
const isNew = (value: unknown): boolean => value === undefined || value === null || value === '' || value === 'new';

const at = (data: unknown, path: string): unknown => path.split('.').reduce<unknown>((into, key) => (into !== null && typeof into === 'object' ? Reflect.get(into, key) : undefined), data);

const SHOWN_ON_A_BUTTON = ['label', 'picture', 'src', 'value'];

const fieldsOf = (screen: Screen, origin: string): Field[] => {
  const met = new Map<string, number>();
  return screen.controls
    .filter((control) => control.origin === origin)
    .map((control) => {
      const base = JSON.stringify([control.component, control.path ?? control.ref]);
      const nth = met.get(base) ?? 0;
      met.set(base, nth + 1);
      const value = control.takesValue ? control.current : Object.fromEntries(SHOWN_ON_A_BUTTON.map((prop) => [prop, control.props[prop] ?? null]));
      return { key: `${base}#${String(nth)}`, label: labelOf(control), value, takesValue: control.takesValue };
    });
};

const changedBetween = (first: readonly Field[], now: readonly Field[]): ChangedField[] =>
  now.flatMap((field) => {
    const was = first.find((one) => one.key === field.key);
    if (was === undefined || same(was.value, field.value)) return [];
    return [field.takesValue ? { key: field.key, label: field.label, before: was.value ?? null, after: field.value ?? null } : { key: null, label: field.label, before: null, after: null }];
  });

const LONGEST_NAME = 80;
const thingOf = (screen: Screen, origin: string): string => {
  const first = screen.controls.find((control) => control.origin === origin && control.takesValue && control.choices === undefined && typeof control.current === 'string');
  return typeof first?.current === 'string' ? first.current.slice(0, LONGEST_NAME) : '';
};

// The actions a press of a control opens, as its action says it.
const opensOf = (definition: ActionDefinition | undefined, ref: string): string[] =>
  (definition?.triggers ?? [])
    .filter((trigger) => 'ref' in trigger && trigger.ref === ref)
    .flatMap((trigger) => [...JSON.stringify(trigger).matchAll(/"push":\{[^{}]*?"action":"([^"$]+)"/g)].flatMap((found) => (found[1] === undefined ? [] : [found[1]])));

export const createDesk = (deps: DeskDeps): Desk => {
  const seats = new Map<string, Seat>();
  const seatOf = (agent: Agent): Seat => {
    const now = Date.now();
    for (const [principal, seat] of seats) if (now - seat.at > SEAT_KEPT_MS) seats.delete(principal);
    const seat = seats.get(agent.principal) ?? { shown: undefined, turn: Promise.resolve(), at: now, first: new Map(), inputs: new Map() };
    seat.at = now;
    seats.set(agent.principal, seat);
    return seat;
  };

  const inTurn = <Done>(agent: Agent, work: (at: Work) => Promise<Done>): Promise<Done> => {
    const seat = seatOf(agent);
    const done = seat.turn.then(async () => {
      const open = await deps.openShell(deps.inner.of(agent.principal), agent.principal);
      try {
        return await work({ seat, open, agent });
      } finally {
        open.leave();
      }
    });
    seat.turn = done.catch(() => undefined);
    return done;
  };

  const screenOf = ({ open }: Work): Screen => readScreen(open.shell, deps.hiddenProps);

  // What each editor showed first is what a change is told against.
  const settle = async (work: Work): Promise<{ screen: Screen; idle: boolean }> => {
    const { seat, open } = work;
    const idle = await shellIdle(open.shell, { waitMs: IDLE_MS });
    const screen = screenOf(work);
    const here = new Set(Object.values(open.shell.getState().canvases).flatMap((canvas) => canvas.stack.map((instance) => instance.id)));
    for (const known of [seat.first, seat.inputs]) for (const origin of [...known.keys()]) if (!here.has(origin)) known.delete(origin);
    for (const { origin } of screen.controls) if (origin !== undefined && !seat.first.has(origin)) seat.first.set(origin, fieldsOf(screen, origin));
    seat.shown = screen;
    return { screen, idle };
  };

  const said = ({ screen, idle }: { screen: Screen; idle: boolean }): string =>
    [screen.text === '' ? 'Nothing is open.' : screen.text, ...(idle ? [] : ['(Still working: ask for the screen again.)'])].join('\n');

  const writes = { known: new Set<string>(), at: 0 };
  const writesOf = async (agent: Agent): Promise<ReadonlySet<string>> => {
    if (Date.now() - writes.at > 60_000) {
      for (const one of await offeredWrites(deps.wireOf(deps.inner.of(agent.principal)))) writes.known.add(one);
      writes.at = Date.now();
    }
    return writes.known;
  };

  const doesWrite = (definition: ActionDefinition | undefined, name: string, known: ReadonlySet<string>, functions: boolean): boolean => {
    const endpoint = definition?.endpoints?.[name];
    if (endpoint === undefined) return false;
    if ('fn' in endpoint) return functions && !(typeof endpoint.fn === 'string' && deps.asks?.includes(endpoint.fn) === true);
    const names = JSON.stringify(endpoint);
    return [...known].some((fingerprint) => names.includes(`"${fingerprint}"`));
  };

  const send = async ({ open }: Work, { canvas, event }: Sent): Promise<void> => {
    open.dispatch(canvas, event);
    await shellIdle(open.shell, { waitMs: IDLE_MS });
  };

  // A press, or a fill that takes effect at once: done, listened to, and kept as a change where something was written.
  const does = async (work: Work, control: Control, sent: Sent, pressed: string): Promise<{ ran: Ran[]; made: Made | undefined }> => {
    const { seat, open, agent } = work;
    const known = await writesOf(agent);
    const { origin } = control;
    const runtime = origin === undefined ? undefined : open.shell.getRuntime(origin);
    const definition = runtime?.definition;
    const before = screenOf(work);
    const ran: Ran[] = [];
    let data: unknown = runtime?.getData();
    const stops = [
      open.shell.onEndpoint(({ name, ok, status, instanceId }: EndpointEvent) => {
        ran.push({ name, ok, status, wrote: ok && instanceId === origin && doesWrite(definition, name, known, pressed !== '') });
      }),
      ...(runtime === undefined ? [] : [runtime.onDataChange((now) => void (data = now))]),
    ];
    try {
      await send(work, sent);
    } finally {
      for (const stop of stops) stop();
    }
    if (origin === undefined || definition === undefined || !ran.some((one) => one.wrote)) return { ran, made: undefined };
    const after = pressed === '' ? screenOf(work) : before;
    const input = seat.inputs.get(origin) ?? null;
    const way = deps.undo?.[definition.id]?.made;
    const found = way !== undefined && input !== null && isNew(input[way.input]) ? at(data, way.id) : undefined;
    const made: Made = {
      editor: definition.id,
      title: definition.title ?? definition.id,
      thing: thingOf(after, origin),
      pressed,
      input,
      fields: changedBetween(seat.first.get(origin) ?? [], fieldsOf(after, origin)),
      made: typeof found === 'number' || (typeof found === 'string' && found !== '') ? String(found) : null,
    };
    seat.first.delete(origin);
    return { ran, made };
  };

  const openEditor = async (work: Work, editor: string, input: Record<string, unknown>): Promise<{ screen: Screen; idle: boolean }> => {
    const { shell } = work.open;
    const { canvases } = shell.getState();
    for (const [id, state] of Object.entries(canvases)) if (state.stack.length > 0) shell.clear(id);
    const canvas = deps.canvas ?? Object.keys(canvases)[0];
    if (canvas === undefined) throw new Error('This app has no place to open an editor.');
    work.seat.inputs.set(shell.push(canvas, editor, input, deps.with === undefined ? undefined : [...deps.with]), input);
    return settle(work);
  };

  const editorsOf: Desk['editorsOf'] = async (agent) => {
    const { roles, installed } = await deps.resolveIdentity(agent.principal);
    const actions = deps.actions();
    return deps.grantedActionIds(roles, installed).flatMap((id) => {
      const action = actions[id];
      return action === undefined ? [] : [action];
    });
  };

  const deadEnd = async ({ open, agent }: Work, control: Control, sent: Sent): Promise<string> => {
    const granted = new Set((await editorsOf(agent)).map((one) => one.id));
    const ref = sent.event['ref'];
    const definition = control.origin === undefined ? undefined : open.shell.getRuntime(control.origin)?.definition;
    const missing = typeof ref === 'string' ? opensOf(definition, ref).filter((action) => !granted.has(action)) : [];
    const why = missing.length === 0 ? 'The press changed nothing.' : `The press did nothing: it opens ${missing.join(', ')}, which your connection is not given.`;
    return `${why} There is no other way to it from here: tell the person, who can do it in the app.`;
  };

  const pressNow = async (work: Work, control: Control): Promise<{ ran: Ran[]; made: Made | undefined; after: { screen: Screen; idle: boolean }; sent: Sent; still: boolean }> => {
    const before = screenOf(work).text;
    const sent = pressOfControl(control, deps.pressOf);
    const { ran, made } = await does(work, control, sent, labelOf(control));
    const after = await settle(work);
    return { ran, made, after, sent, still: ran.length === 0 && after.screen.text === before };
  };

  const activeOf = ({ open }: Work): string => {
    const { canvases } = open.shell.getState();
    return canvases[deps.canvas ?? Object.keys(canvases)[0] ?? '']?.active?.id ?? '';
  };

  const labelled = (work: Work, label: string): Control => {
    const found = screenOf(work)
      .controls.filter((control) => !control.takesValue && labelOf(control) === label)
      .at(-1);
    if (found === undefined || found.disabled) throw new Error(`It could not be undone: the editor has no "${label}" to press now.`);
    return found;
  };

  return {
    editorsOf,
    show: (agent) => inTurn(agent, async (work) => said(await settle(work))),
    shows: (agent, words) => seats.get(agent.principal)?.shown?.text.includes(words) === true,
    open: (agent, editor, input) => inTurn(agent, async (work) => said(await openEditor(work, editor, input))),
    fill: (agent, values) =>
      inTurn(agent, async (work) => {
        const { shown } = work.seat;
        const refusals: string[] = [];
        for (const { control: number, value } of values) {
          try {
            const control = controlNow(number, shown, screenOf(work));
            const { made } = await does(work, control, fillOf(control, value, deps.pressOf), '');
            if (made !== undefined) await deps.record(agent, made);
          } catch (error) {
            refusals.push(`Not filled in: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return [...refusals, said(await settle(work))].join('\n');
      }),
    press: (agent, number) =>
      inTurn(agent, async (work) => {
        const control = controlNow(number, work.seat.shown, screenOf(work));
        const { ran, made, after, sent, still } = await pressNow(work, control);
        if (made !== undefined) await deps.record(agent, made);
        const told = ran.map(({ name, ok, status }) => `${name}: ${ok ? 'done' : `refused (${String(status)})`}`).join(', ');
        return [...(ran.length === 0 ? [] : [`What the press ran — ${told}.`]), ...(still ? [await deadEnd(work, control, sent)] : []), said(after)].join('\n');
      }),
    putBack: (agent, change) =>
      inTurn(agent, async (work) => {
        const ways = deps.undo?.[change.editor];
        const isMade = change.made !== null && ways?.made !== undefined;
        const input = isMade && ways?.made !== undefined ? { [ways.made.input]: change.made } : (change.input ?? {});
        const presses = isMade ? (ways?.made?.press ?? []) : change.fields.length === 0 ? (ways?.press?.[change.pressed] ?? []) : change.pressed === '' ? [] : [change.pressed];
        await openEditor(work, (isMade ? ways?.made?.editor : undefined) ?? change.editor, input);
        const done: Made[] = [];
        if (!isMade) {
          for (const field of change.fields) {
            const find = (): Field | undefined => fieldsOf(screenOf(work), activeOf(work)).find((one) => one.key === field.key);
            const now = find();
            if (now === undefined) throw new Error(`It could not be undone: the editor has no "${field.label}" now.`);
            if (!same(now.value, field.after)) throw new Error(`It was not undone: "${field.label}" was changed again since, and is ${JSON.stringify(now.value)} now.`);
          }
          for (const field of change.fields) {
            const screen = screenOf(work);
            const index = fieldsOf(screen, activeOf(work)).findIndex((one) => one.key === field.key);
            const control = screen.controls.filter((one) => one.origin === activeOf(work))[index];
            if (control === undefined) throw new Error(`It could not be undone: "${field.label}" left the editor.`);
            const { made } = await does(work, control, fillOf(control, field.before, deps.pressOf), '');
            if (made !== undefined) done.push(made);
          }
        }
        for (const label of presses) {
          const { made, ran } = await pressNow(work, labelled(work, label));
          if (ran.some((one) => !one.ok)) throw new Error('It was not undone: the editor refused it.');
          if (made !== undefined) done.push(made);
        }
        const last = done.at(-1);
        if (last === undefined) throw new Error('It was not undone: the editor saved nothing.');
        return last;
      }),
  };
};
