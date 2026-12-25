import type { Acted, Hands, Made, PutBack, UndoWays, Work } from './desk';
import { labelOf } from './controls';
import type { Control } from './screen';
import { alike, controlAt, fieldsOf, same } from './tracking';
import type { ChangedField, Field } from './tracking';

const labelled = (work: Work, { screenOf, activeOf }: Hands, label: string, on: unknown): Control => {
  const named = screenOf(work).controls.filter((control) => !control.takesValue && labelOf(control) === label && (on === null || same(control.props['value'], on)));
  const here = named.filter((control) => control.origin === activeOf(work));
  const [only, ...others] = here.length > 0 ? here : named;
  if (only === undefined || only.disabled) throw new Error(`It could not be undone: the editor has no "${label}" to press now.`);
  if (others.length > 0) throw new Error(`It could not be undone: the editor has more than one "${label}", and which is meant is not known.`);
  return only;
};

type Now = { fields: readonly Field[] };
const nowOf = (work: Work, { screenOf, activeOf }: Hands): Now => ({ fields: fieldsOf(screenOf(work), activeOf(work)) });
// Another editor of the same thing has fields of its own, told apart by their words.
const found = ({ fields }: Now, { key, label }: ChangedField): Field | undefined => fields.find((field) => field.key === key) ?? fields.find((field) => field.label === label && field.kept !== 'not');

const checkedAsLeft = (work: Work, hands: Hands, change: Made): void => {
  const now = nowOf(work, hands);
  const kept = change.fields.filter(({ key }) => key !== null);
  const seen = kept.flatMap((field) => {
    const there = found(now, field);
    if (there === undefined && change.made === null) throw new Error(`It could not be undone: the editor has no "${field.label}" now.`);
    if (there !== undefined && !alike(there.value, field.after))
      throw new Error(`It was not undone: "${field.label}" is ${JSON.stringify(there.value ?? null)} there now, and not ${JSON.stringify(field.after)} as it was left.`);
    return there === undefined ? [] : [there];
  });
  if (kept.length > 0 && seen.length === 0) throw new Error('It was not undone: whether it is as it was left cannot be told in its editor.');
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
      const wrong = (): ChangedField[] => change.fields.filter((field) => !alike(found(nowOf(work, hands), field)?.value, field.before));
      // One can set another as it is chosen, so what is not as it was then is filled in once more, and what is not even
      // then is not saved.
      for (const round of [change.fields, undefined]) {
        for (const { key, label, before } of round ?? wrong()) {
          const control = controlAt(screenOf(work), activeOf(work), key);
          if (control === undefined) throw new Error(`It could not be undone: "${label}" left the editor.`);
          done(await fillNow(work, control, before));
        }
      }
      const [still] = wrong();
      if (still !== undefined) throw new Error(`It could not be undone: the editor does not take "${still.label}" as it was, ${JSON.stringify(still.before)}.`);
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
