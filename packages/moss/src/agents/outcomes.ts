import type { ActionDefinition, Shell } from '@niscorp/nova';
import type { FeatureSeams, OpenShell } from '../feature';

const VEX = /\/api\/vex\b/;
// Nova's own, where neither the endpoint nor the app says how long a call may take.
const CALLS_LAST_MS = 30_000;

export type Ran = {
  name: string;
  ok: boolean;
  status: number;
  // No answer came, and what became of it is not known.
  lost: boolean;
  origin: string;
  definition: ActionDefinition | undefined;
  wrote: boolean;
  // A write that was answered and found nothing to write to.
  foundNothing: boolean;
  // Rows were made, and not only changed.
  inserted: boolean;
};

export type Listening = {
  ran: () => Ran[];
  dataBefore: (origin: string) => unknown;
  // As it was last, also of an instance that is gone by now.
  dataAfter: (origin: string) => unknown;
  stop: () => void;
};

type Heard = { fingerprint: string; rows: number; inserted: boolean };
type EndpointEvent = Parameters<Parameters<Shell['onEndpoint']>[0]>[0];

type Written = Pick<Ran, 'wrote' | 'foundNothing' | 'inserted'>;
const NOTHING: Written = { wrote: false, foundNothing: false, inserted: false };

// What an endpoint did is read from what was really written while it ran, where vex wrote it. A function, and an address
// of the app's own that is not only read, are taken to write: the app names the functions that only answer (`asks`).
const writtenBy = ({ ok, lost, definition, name }: Pick<Ran, 'ok' | 'lost' | 'definition' | 'name'>, heard: readonly Heard[], asks: readonly string[]): Written => {
  const endpoint = definition?.endpoints?.[name];
  if (endpoint === undefined || (!ok && !lost)) return NOTHING;
  if ('fn' in endpoint) return { ...NOTHING, wrote: ok && !(typeof endpoint.fn === 'string' && asks.includes(endpoint.fn)) };
  const text = JSON.stringify(endpoint);
  if (!VEX.test(text)) return { ...NOTHING, wrote: ok && endpoint.method !== undefined && endpoint.method !== 'GET' };
  // One whose fingerprint is worked out as it is asked names none here.
  const names = /"fingerprint":"[^"$]+"/.test(text);
  const its = heard.filter(({ fingerprint }) => !names || text.includes(`"${fingerprint}"`));
  const rows = its.reduce((sum, one) => sum + one.rows, 0);
  return { wrote: rows > 0, foundNothing: ok && its.length > 0 && rows === 0, inserted: its.some((one) => one.inserted) };
};

// Nova says 0 for a call nobody answered, and for a function that threw: one that threw did so before its time was up.
const isLost = ({ ok, status, kind, ms, name }: EndpointEvent, definition: ActionDefinition | undefined, callsLastMs: number): boolean =>
  !ok && status === 0 && (kind === 'http' || ms >= (definition?.endpoints?.[name]?.timeoutMs ?? callsLastMs) - 20);

// `userId`: whom the app writes as for this agent, which need not be the name its person signs in under.
export const listen = ({ shell, callsLastMs = CALLS_LAST_MS }: OpenShell, userId: unknown, onWrite: FeatureSeams['onWrite'], asks: readonly string[]): Listening => {
  const instances = Object.values(shell.getState().canvases).flatMap((canvas) => canvas.stack.map((instance) => instance.id));
  const definitions = new Map(instances.map((id) => [id, shell.getRuntime(id)?.definition]));
  const before = new Map(instances.map((id) => [id, shell.getRuntime(id)?.getData()]));
  const after = new Map(before);
  const events: { event: EndpointEvent; definition: ActionDefinition | undefined }[] = [];
  const heard: Heard[] = [];
  const stops = [
    shell.onEndpoint((event) => void events.push({ event, definition: shell.getRuntime(event.instanceId)?.definition ?? definitions.get(event.instanceId) })),
    onWrite(({ fingerprint, writes, scope }) => {
      if (scope['userId'] !== userId) return;
      heard.push({ fingerprint, rows: writes.reduce((sum, { rows }) => sum + rows.length, 0), inserted: writes.some(({ op, rows }) => op === 'insert' && rows.length > 0) });
    }),
    ...instances.flatMap((id) => {
      const runtime = shell.getRuntime(id);
      return runtime === undefined ? [] : [runtime.onDataChange((now) => void after.set(id, now))];
    }),
  ];
  return {
    ran: () =>
      events.map(({ event, definition }) => {
        const { name, ok, status, instanceId: origin } = event;
        const lost = isLost(event, definition, callsLastMs);
        return { name, ok, status, lost, origin, definition, ...writtenBy({ name, ok, lost, definition }, heard, asks) };
      }),
    dataBefore: (origin) => before.get(origin),
    dataAfter: (origin) => after.get(origin),
    stop: () => {
      for (const stop of stops) stop();
    },
  };
};

const outcome = ({ ok, status, lost, wrote, foundNothing }: Ran): string => {
  if (foundNothing) return 'answered, but there was nothing to change: what it was for is gone, or is not as it was';
  if (ok) return 'done';
  if (!lost) return status === 0 ? 'failed' : `refused (${String(status)})`;
  return wrote ? 'done, though its answer did not come' : 'no answer came in time, so it is NOT KNOWN whether it was done: look before you do it again';
};

// What was only read, and was answered, is on the screen and needs no word.
export const outcomesAsText = (ran: readonly Ran[]): string =>
  ran
    .filter((one) => one.wrote || one.foundNothing || !one.ok)
    .map((one) => `${one.name}: ${outcome(one)}`)
    .join(', ');

// Whether what an endpoint sends names a field of the action's data, or something the field is part of. `unknown`: a
// function is given everything, and what is bound to nothing has no name.
export const sends = (ran: Pick<Ran, 'definition' | 'name'>, path: string | undefined): 'yes' | 'no' | 'unknown' => {
  const endpoint = ran.definition?.endpoints?.[ran.name];
  if (path === undefined || endpoint === undefined || 'fn' in endpoint) return 'unknown';
  return names(endpoint, path) ? 'yes' : 'no';
};

const names = (written: unknown, path: string): boolean => {
  const text = JSON.stringify(written);
  const keys = path.split('.');
  return keys.some((_, at) => new RegExp(`\\$\\.${keys.slice(0, at + 1).join('\\.')}(?![\\w.])`).test(text));
};

// What a field is called in the action's data: its path, and every name the action sets it to, as it is typed or chosen or
// before it saves. None: nothing says what becomes of it.
export const namesOf = (definition: ActionDefinition | undefined, path: string | undefined, ref: string): string[] => [
  ...(path === undefined ? [] : [path]),
  ...(definition?.triggers ?? []).flatMap((trigger) => {
    const steps = JSON.stringify(trigger.do);
    const its = (path !== undefined && names(trigger.do, path)) || ('ref' in trigger && trigger.ref === ref && steps.includes('@event.payload'));
    return its ? [...steps.matchAll(/"set":"([^"]+)"/g)].flatMap(([, to]) => (to === undefined ? [] : [to])) : [];
  }),
];
