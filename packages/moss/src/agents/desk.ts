import { randomBytes } from 'node:crypto';
import type { ActionDefinition } from '@niscorp/nova';
import type { FeatureSeams, OpenShell } from '../feature';
import type { Agent, InnerTokens } from './connections';
import { controlNow, fillOf, labelOf, pressOfControl, rowKey } from './controls';
import type { PressOf, Sent } from './controls';
import { listen, namesOf, outcomesAsText, sends } from './outcomes';
import type { Listening, Ran } from './outcomes';
import { at, isFunction, isId, opensNew, opensOf } from './definitions';
import { putBack } from './put-back';
import { readScreen } from './screen';
import type { Control, Screen } from './screen';
import { changedField, controlAt, fieldOf, fieldsOf, lostOf, same, see, thingOf, track } from './tracking';
import type { ChangedField, Seen, Touched } from './tracking';

const WAIT_MS = 20_000;
// What is not done by then is listened to for this much longer: nova gives an endpoint 30 seconds.
const LATE_MS = 45_000;
const LONGEST_ADDRESS = 2000;
const SEAT_KEPT_MS = 60 * 60_000;

export type Made = {
  editor: string;
  title: string;
  thing: string;
  pressed: string;
  // Which of several the pressed button was for: its value.
  pressed_on: unknown;
  // Null: with what it can be opened again is not known.
  input: Record<string, unknown> | null;
  fields: readonly ChangedField[];
  is_new: boolean;
  // The id of what was made.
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
  Pick<FeatureSeams, 'openShell' | 'endShell' | 'onWrite' | 'scopeOf' | 'resolveIdentity' | 'grantedActionIds' | 'actions'> & {
    inner: InnerTokens;
    record: (agent: Agent, made: Made) => Promise<void>;
    // How long an answer waits for what it started.
    waitMs?: number;
  };

export type PutBack = { made: readonly Made[]; problem?: string };

export type Desk = {
  editorsOf: (agent: Agent) => Promise<ActionDefinition[]>;
  show: (agent: Agent) => Promise<string>;
  open: (agent: Agent, editor: string, input: Record<string, unknown>) => Promise<string>;
  fill: (agent: Agent, screen: string, values: readonly { control: number; value: unknown }[]) => Promise<string>;
  press: (agent: Agent, screen: string, control: number) => Promise<string>;
  // Whether a picture is on the screen last shown, and not because its address was typed there.
  shows: (agent: Agent, picture: string) => boolean;
  putBack: (agent: Agent, change: Made) => Promise<PutBack>;
  close: (principal: string) => Promise<void>;
};

type Seat = {
  shown: Screen | undefined;
  // Of the screen last shown. A number means nothing without it: two calls sent at once, or another process, saw another screen.
  id: string;
  turn: Promise<unknown>;
  at: number;
  touched: Touched;
  seen: Seen;
  // The addresses the agent filled in in this editor: a picture there is on the screen because it was typed.
  typed: Set<string>;
  inputs: Map<string, Record<string, unknown> | null>;
  saved: Set<string>;
};
const emptySeat = (id: string, at: number): Seat => ({
  shown: undefined,
  id,
  turn: Promise.resolve(),
  at,
  touched: new Map(),
  seen: new Map(),
  typed: new Set(),
  inputs: new Map(),
  saved: new Set(),
});

export type Work = { seat: Seat; open: OpenShell; agent: Agent; late: Promise<unknown>[]; waitMs: number };
export type Acted = { ran: Ran[]; made: Made[]; idle: boolean };

export type Hands = {
  screenOf: (work: Work) => Screen;
  activeOf: (work: Work) => string;
  // Answers what opening it wrote, which is nothing as a rule.
  openEditor: (work: Work, editor: string, input: Record<string, unknown>) => Promise<Made[]>;
  fillNow: (work: Work, control: Control, value: unknown) => Promise<Acted>;
  pressNow: (work: Work, control: Control) => Promise<Acted>;
};

export const createDesk = (deps: DeskDeps): Desk => {
  const seats = new Map<string, Seat>();
  const newId = (): string => randomBytes(3).toString('hex');
  const seatOf = (principal: string): Seat => {
    const now = Date.now();
    for (const [other, seat] of seats) if (now - seat.at > SEAT_KEPT_MS) seats.delete(other);
    const seat = seats.get(principal) ?? emptySeat(newId(), now);
    seat.at = now;
    seats.set(principal, seat);
    return seat;
  };

  // One agent's shell is one screen: what is asked of it is done in turn, and the next waits for what is still running.
  const inTurn = <Done>(agent: Agent, work: (at: Work) => Promise<Done>, waitMs = deps.waitMs ?? WAIT_MS): Promise<Done> => {
    const seat = seatOf(agent.principal);
    const late: Promise<unknown>[] = [];
    let leave = (): void => undefined;
    const done = seat.turn.then(async () => {
      const open = await deps.openShell(deps.inner.of(agent.principal), agent.principal);
      if (open === undefined) throw new Error('This connection was ended.');
      leave = open.leave;
      return work({ seat, open, agent, late, waitMs });
    });
    seat.turn = done
      .catch(() => undefined)
      .then(() => Promise.allSettled(late))
      .then(() => leave());
    return done;
  };

  const screenOf = ({ open }: Work): Screen => readScreen(open.shell, deps.hiddenProps);

  const show = async (work: Work, notes: readonly string[] = []): Promise<string> => {
    const { seat, open } = work;
    const idle = work.late.length === 0 && (await open.idle(work.waitMs));
    const screen = screenOf(work);
    const here = new Set(Object.values(open.shell.getState().canvases).flatMap((canvas) => canvas.stack.map((instance) => instance.id)));
    for (const known of [seat.touched, seat.seen, seat.inputs]) for (const origin of [...known.keys()]) if (!here.has(origin)) known.delete(origin);
    for (const origin of [...seat.saved]) if (!here.has(origin)) seat.saved.delete(origin);
    see(seat.seen, screen);
    seat.shown = screen;
    seat.id = newId();
    return [
      ...(open.renewed ? ['What you may do here was changed, so what was open was closed.'] : []),
      ...notes,
      `Screen ${seat.id}`,
      screen.text === '' ? 'Nothing is open.' : screen.text,
      ...(idle ? [] : ['(Still working: ask for the screen again before you do anything more.)']),
    ].join('\n');
  };

  // What the agent filled in and a write took with it: what its request names, by a name the action gives it. Of a press
  // also what cannot be told, as where a function was given everything. What was not taken stays, for the button that saves it.
  const savedFields = (touched: Touched, writers: readonly Ran[], seen: Screen, isFill: boolean): ChangedField[] => {
    const [first] = writers;
    if (first === undefined) return [];
    const its = touched.get(first.origin);
    return [...(its ?? [])].flatMap(([key, { label, path, ref, before, last, kept, choices }]) => {
      const known = namesOf(first.definition, path, ref);
      const sent = writers.flatMap((writer) => (known.length === 0 ? [sends(writer, undefined)] : known.map((one) => sends(writer, one))));
      const taken = sent.includes('yes') || (!isFill && (kept === 'not' || sent.includes('unknown')));
      if (!taken) return [];
      its?.delete(key);
      const now = fieldsOf(seen, first.origin).find((field) => field.key === key)?.value ?? last;
      return same(before, now) ? [] : [changedField({ key, label, kept, choices }, before, now)];
    });
  };

  const madeBy = ({ seat }: Work, writers: readonly Ran[], heard: Listening, control: Control, sent: Sent | undefined, seen: { before: Screen; after: Screen }): Made[] => {
    const [writer] = writers;
    if (writer?.definition === undefined) return [];
    const { origin, definition } = writer;
    const filled = sent === undefined ? undefined : fieldOf(seen.before, control);
    if (filled !== undefined) seat.touched.get(origin)?.delete(filled.key);
    const now = filled === undefined || control.origin === undefined ? undefined : controlAt(seen.after, control.origin, filled.key)?.current;
    const own = filled === undefined ? [] : [changedField(filled, filled.value, same(now, filled.value) || now === undefined ? sent?.event['payload'] : now)];
    const fields = [...savedFields(seat.touched, writers, seen.before, filled !== undefined), ...own];

    const input = seat.inputs.get(origin);
    const way = deps.undo?.[definition.id]?.made;
    const inserted = writers.some((one) => one.inserted);
    const fresh = input !== undefined && input !== null && !seat.saved.has(origin) && opensNew(way, input, inserted);
    const found = way === undefined ? undefined : at(heard.dataAfter(origin), way.id);
    const made = fresh && way !== undefined && isId(found) && !isId(at(heard.dataBefore(origin), way.id)) ? String(found) : null;
    // What was new is there from now on: its editor, if it stays open, is that thing's.
    if (fresh && (way === undefined || made !== null)) {
      seat.saved.add(origin);
      seat.inputs.set(origin, made === null || way === undefined || way.editor !== undefined ? null : { ...input, [way.input]: made });
    }
    // Asked first, it was another button that did it, and that one is not on the editor to be pressed again.
    const elsewhere = control.origin !== origin;
    return [
      {
        editor: definition.id,
        title: definition.title ?? definition.id,
        thing: thingOf(filled === undefined ? seen.before : seen.after, origin),
        pressed: sent === undefined ? labelOf(control) : '',
        pressed_on: sent === undefined ? (control.props['value'] ?? null) : null,
        input: input ?? null,
        fields: elsewhere ? fields.map((field) => ({ ...field, key: null })) : fields,
        is_new: fresh,
        made,
      },
    ];
  };

  const KEPT_NOT = 'It was saved, but could not be kept in the list of changes, so it cannot be undone from there.';
  const keep = async (agent: Agent, made: readonly Made[]): Promise<string[]> => {
    const notes = await Promise.all(
      made.map((one) =>
        deps.record(agent, one).then(
          () => [],
          (error: unknown) => {
            console.error('[moss:agents] a change of an agent could not be kept:', error);
            return [KEPT_NOT];
          },
        ),
      ),
    );
    return [...new Set(notes.flat())];
  };

  const writersOf = (ran: readonly Ran[]): Ran[][] => {
    const wrote = ran.filter((one) => one.wrote);
    return [...new Set(wrote.map(({ origin }) => origin))].map((origin) => wrote.filter((one) => one.origin === origin));
  };

  // A press, or a fill, done and listened to until all of it is over. What takes longer than is waited for is kept as a
  // change when it ends, and nothing else is done on this screen before that.
  const act = async (work: Work, control: Control, sent: Sent, isFill: boolean): Promise<Acted> => {
    const { seat, open, agent, waitMs } = work;
    // Between two of them a person can have ended the connection, or taken back what it was let.
    if (!(await open.stands())) throw new Error('Nothing more was done: what you may do here was changed or ended.');
    const { userId } = await deps.scopeOf(agent.principal);
    const before = screenOf(work);
    see(seat.seen, before);
    const heard = listen(open, userId, deps.onWrite, deps.asks ?? []);
    const over = (): { ran: Ran[]; made: Made[] } => {
      heard.stop();
      const ran = heard.ran();
      const seen = { before, after: screenOf(work) };
      const writers = writersOf(ran);
      const made = writers.flatMap((its) => madeBy(work, its, heard, control, isFill ? sent : undefined, seen));
      const wrote = new Set(writers.flatMap((its) => its.map(({ origin }) => origin)));
      track(seat.touched, seat.seen, seen.before, seen.after, wrote, isFill ? fieldOf(before, control)?.key : undefined);
      see(seat.seen, seen.after);
      return { ran, made };
    };
    open.dispatch(sent.canvas, sent.event);
    if (await open.idle(waitMs)) return { ...over(), idle: true };
    work.late.push(open.idle(LATE_MS).then(() => keep(agent, over().made)));
    return { ran: heard.ran(), made: [], idle: false };
  };

  const fillNow: Hands['fillNow'] = (work, control, value) => {
    const sent = fillOf(control, value, deps.pressOf);
    if (typeof value === 'string' && value.includes('/') && value.length <= LONGEST_ADDRESS) work.seat.typed.add(value);
    return act(work, control, sent, true);
  };
  const pressNow: Hands['pressNow'] = (work, control) => act(work, control, pressOfControl(control, deps.pressOf), false);

  const openEditor: Hands['openEditor'] = async (work, editor, input) => {
    const { shell } = work.open;
    const { canvases } = shell.getState();
    for (const [id, state] of Object.entries(canvases)) if (state.stack.length > 0) shell.clear(id);
    const canvas = deps.canvas ?? Object.keys(canvases)[0];
    if (canvas === undefined) throw new Error('This app has no place to open an editor.');
    work.seat.typed.clear();
    const { userId } = await deps.scopeOf(work.agent.principal);
    const heard = listen(work.open, userId, deps.onWrite, deps.asks ?? []);
    const opened = shell.push(canvas, editor, input, deps.with === undefined ? undefined : [...deps.with]);
    work.seat.inputs.set(opened, input);
    await work.open.idle(work.waitMs);
    heard.stop();
    // An editor that writes as it opens: rows that were written are told. A function it calls then is taken to answer.
    const wrote = writersOf(heard.ran().filter((one) => !isFunction(one)));
    return wrote.flatMap(([one]) =>
      one?.definition === undefined
        ? []
        : [{ editor: one.definition.id, title: one.definition.title ?? one.definition.id, thing: '', pressed: 'Open', pressed_on: null, input: null, fields: [], is_new: false, made: null }],
    );
  };

  const editorsOf: Desk['editorsOf'] = async (agent) => {
    const { roles, installed } = await deps.resolveIdentity(agent.principal);
    const actions = deps.actions();
    return deps.grantedActionIds(roles, installed).flatMap((id) => {
      const action = actions[id];
      return action === undefined ? [] : [action];
    });
  };

  const deadEnd = async (agent: Agent, control: Control, definition: ActionDefinition | undefined): Promise<string> => {
    const granted = new Set((await editorsOf(agent)).map((one) => one.id));
    const ref = pressOfControl(control, deps.pressOf).event['ref'];
    const missing = typeof ref === 'string' ? opensOf(definition, ref).filter((action) => !granted.has(action)) : [];
    const why = missing.length === 0 ? 'The press changed nothing.' : `The press did nothing: it opens ${missing.join(', ')}, which your connection is not given.`;
    return `${why} There is no other way to it from here: tell the person, who can do it in the app.`;
  };

  const isShown = (seat: Seat, screen: string): boolean => seat.shown !== undefined && seat.id === screen;
  const OLD = 'NOTHING WAS DONE: that is not the screen as it was last shown to you. Here it is now; look at it, then use its numbers and its name.';
  const wordsOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

  const activeOf: Hands['activeOf'] = ({ open }) => {
    const { canvases } = open.shell.getState();
    return canvases[deps.canvas ?? Object.keys(canvases)[0] ?? '']?.active?.id ?? '';
  };
  const hands: Hands = { screenOf, activeOf, openEditor, fillNow, pressNow };

  return {
    editorsOf,
    show: (agent) => inTurn(agent, (work) => show(work)),
    shows: (agent, picture) => {
      const seat = seats.get(agent.principal);
      return seat?.shown?.pictures.has(picture) === true && picture !== '' && ![...seat.typed].some((typed) => typed.includes(picture));
    },
    open: (agent, editor, input) =>
      inTurn(agent, async (work) => {
        const made = await openEditor(work, editor, input);
        return show(work, [...(made.length === 0 ? [] : ['Opening it already saved something.']), ...(await keep(agent, made))]);
      }),
    fill: (agent, screen, values) =>
      inTurn(agent, async (work) => {
        const { seat } = work;
        if (work.open.renewed || !isShown(seat, screen)) return show(work, [OLD]);
        const { shown } = seat;
        const rows = new Map<string, string>();
        const notes: string[] = [];
        for (const { control: number, value } of values) {
          if (work.late.length > 0) {
            notes.push(`Not filled in: [${String(number)}], as what came before it is still running.`);
            continue;
          }
          try {
            const control = controlNow(number, shown, screenOf(work), rows);
            const { ran, made } = await fillNow(work, control, value);
            const row = fieldOf(screenOf(work), control) === undefined ? undefined : screenOf(work).controls.find((one) => rowKey(one) === rowKey(control))?.row;
            if (row !== undefined) rows.set(rowKey(control), row.said);
            const told = outcomesAsText(ran);
            if (told !== '') notes.push(`What filling in "${labelOf(control)}" ran — ${told}.`);
            notes.push(...(await keep(work.agent, made)));
          } catch (error) {
            notes.push(`Not filled in: ${wordsOf(error)}`);
            // Nothing more is shown to who may see it no more.
            if (!(await work.open.stands())) return notes.join('\n');
          }
        }
        return show(work, notes);
      }),
    press: (agent, screen, number) =>
      inTurn(agent, async (work) => {
        const { seat } = work;
        if (work.open.renewed || !isShown(seat, screen)) return show(work, [OLD]);
        const before = screenOf(work);
        let control: Control;
        try {
          control = controlNow(number, seat.shown, before);
          pressOfControl(control, deps.pressOf);
        } catch (error) {
          return show(work, [wordsOf(error)]);
        }
        const lost = control.origin === undefined ? undefined : lostOf(seat.touched, before, control.origin);
        if (lost !== undefined && control.origin !== undefined) {
          seat.touched.get(control.origin)?.delete(lost.key);
          return show(work, [`NOTHING WAS PRESSED: "${lost.label}" was changed since you filled it in, and is ${JSON.stringify(lost.value ?? null)} now. Fill it in again if it is still wanted.`]);
        }
        const definition = control.origin === undefined ? undefined : work.open.shell.getRuntime(control.origin)?.definition;
        if (!(await work.open.stands())) return 'NOTHING WAS PRESSED: what you may do here was changed or ended.';
        const { ran, made, idle } = await pressNow(work, control);
        const told = outcomesAsText(ran);
        const notes = [
          ...(told === '' ? [] : [`What the press ran — ${told}.`]),
          ...(idle ? [] : ['What it does is NOT DONE YET, and whether it will be is not known. Do not press again: ask for the screen in a moment.']),
          ...(await keep(agent, made)),
        ];
        const still = idle && ran.length === 0 && screenOf(work).text === before.text;
        return show(work, still ? [...notes, await deadEnd(agent, control, definition)] : notes);
      }),
    putBack: (agent, change) => inTurn(agent, (work) => putBack(work, hands, change, deps.undo?.[change.editor]), WAIT_MS + LATE_MS),
    close: async (principal) => {
      const seat = seats.get(principal);
      await seat?.turn;
      seats.delete(principal);
      deps.endShell(principal);
    },
  };
};
