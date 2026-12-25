import type { ActionDefinition } from '@niscorp/nova';
import type { Ran } from './outcomes';

// What an action's own definition says, as it is written.
export const isFunction = ({ definition, name }: Ran): boolean => {
  const endpoint = definition?.endpoints?.[name];
  return endpoint !== undefined && 'fn' in endpoint;
};

const isNew = (value: unknown): boolean => value === undefined || value === null || value === '' || value === 'new';
export const isId = (value: unknown): boolean => typeof value === 'number' || (typeof value === 'string' && value !== '');

export const at = (data: unknown, path: string): unknown => path.split('.').reduce<unknown>((into, key) => (into !== null && typeof into === 'object' ? Reflect.get(into, key) : undefined), data);

// Whether it was opened for something new. The app says by which input that is told (`undo`); where it does not, an input
// that says so, or a row that was made. An editor of settings can be opened with nothing, and is no new thing.
export const opensNew = (way: { input: string } | undefined, input: Record<string, unknown>, inserted: boolean): boolean =>
  way === undefined ? inserted || Object.values(input).some(isNew) : isNew(input[way.input]);

// The actions a press of a control opens, as its action says it.
export const opensOf = (definition: ActionDefinition | undefined, ref: string): string[] =>
  (definition?.triggers ?? [])
    .filter((trigger) => 'ref' in trigger && trigger.ref === ref)
    .flatMap((trigger) => [...JSON.stringify(trigger).matchAll(/"push":\{[^{}]*?"action":"([^"$]+)"/g)].flatMap((found) => (found[1] === undefined ? [] : [found[1]])));
