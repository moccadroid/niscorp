import type { Acted, Hands, Made, PutBack, UndoWays, Work } from './desk';
import { labelOf } from './controls';
import type { Control } from './screen';
import { controlAt, fieldsOf, same } from './tracking';

const labelled = (work: Work, { screenOf, activeOf }: Hands, label: string, on: unknown): Control => {
  const named = screenOf(work).controls.filter((control) => !control.takesValue && labelOf(control) === label && (on === null || same(control.props['value'], on)));
  const here = named.filter((control) => control.origin === activeOf(work));
  const [found, ...others] = here.length > 0 ? here : named;
  if (found === undefined || found.disabled) throw new Error(`It could not be undone: the editor has no "${label}" to press now.`);
  if (others.length > 0) throw new Error(`It could not be undone: the editor has more than one "${label}", and which is meant is not known.`);
  return found;
};

const checkedAsLeft = (work: Work, { screenOf, activeOf }: Hands, change: Made): void => {
  const now = new Map(fieldsOf(screenOf(work), activeOf(work)).map((field) => [field.key, field.value]));
  for (const { key, label, after } of change.fields) {
    if (key === null) continue;
    if (!now.has(key)) {
      if (change.made !== null) continue;
      throw new Error(`It could not be undone: the editor has no "${label}" now.`);
    }
    if (!same(now.get(key), after)) throw new Error(`It was not undone: "${label}" is ${JSON.stringify(now.get(key) ?? null)} there now, and not ${JSON.stringify(after)} as it was left.`);
  }
};

// A change taken back through its editor: filled in as it was, and saved with the same button; or what was made taken
// away. Whatever of it was done is answered, also where the rest was not.
export const putBack = async (work: Work, hands: Hands, change: Made, ways: UndoWays | undefined): Promise<PutBack> => {
  const { screenOf, activeOf, openEditor, fillNow, pressNow } = hands;
  const way = change.made === null ? undefined : ways?.made;
  const back = change.fields.length === 0 && change.made === null ? ways?.press?.[change.pressed] : undefined;
  const input = way !== undefined && change.made !== null ? { [way.input]: change.made } : (change.input ?? {});
  await openEditor(work, way?.editor ?? change.editor, input);
  checkedAsLeft(work, hands, change);

  const made: Made[] = [];
  const done = ({ ran, made: its, idle }: Acted): void => {
    made.push(...its);
    if (!idle) throw new Error('It is not known whether it was undone: it is still running. Look in the editor.');
    if (ran.some((one) => !one.ok)) throw new Error('It was not undone: the editor refused it.');
    if (ran.some((one) => one.foundNothing)) throw new Error('It was not undone: what it was for is not there any more.');
  };
  try {
    if (way === undefined) {
      for (const { key, label, before } of change.fields) {
        const control = controlAt(screenOf(work), activeOf(work), key);
        if (control === undefined) throw new Error(`It could not be undone: "${label}" left the editor.`);
        done(await fillNow(work, control, before));
      }
    }
    const presses = way?.press ?? back ?? (change.pressed === '' ? [] : [change.pressed]);
    for (const [nth, label] of presses.entries()) done(await pressNow(work, labelled(work, hands, label, back !== undefined && nth === 0 ? change.pressed_on : null)));
  } catch (error) {
    if (made.length === 0) throw error;
    return { made, problem: `Only part of it was undone. ${error instanceof Error ? error.message : String(error)}` };
  }
  if (made.length === 0) throw new Error('It was not undone: the editor saved nothing.');
  return { made };
};
