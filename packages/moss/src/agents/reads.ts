import { z } from 'zod';
import type { FetchFn } from '@niscorp/nova';

const VEX = '/api/vex';

const ReadSchema = z.looseObject({
  fingerprint: z.string(),
  kind: z.string().nullish(),
  intent: z.string().nullish(),
  context: z.record(z.string(), z.looseObject({ type: z.string().nullish(), optional: z.boolean().nullish() })).nullish(),
});
const DiscoverySchema = z.looseObject({ fingerprints: z.array(ReadSchema) });

export type OfferedRead = z.infer<typeof ReadSchema>;

const discovered = async (wire: FetchFn): Promise<OfferedRead[]> => {
  const answer = await wire(VEX, { method: 'GET' });
  if (!answer.ok) throw new Error(`The reads could not be listed (${String(answer.status)}).`);
  return DiscoverySchema.parse(await answer.json()).fingerprints;
};

export const offeredWrites = async (wire: FetchFn): Promise<string[]> => (await discovered(wire)).filter((one) => one.kind === 'mutation').map((one) => one.fingerprint);

// `named`: the ones the app lets an agent ask. An editor asks what it needs all the same.
export const offeredReads = async (wire: FetchFn, named: readonly string[] | undefined): Promise<OfferedRead[]> =>
  (await discovered(wire)).filter((one) => one.kind !== 'mutation' && (named === undefined || named.includes(one.fingerprint)));

const FailedSchema = z.looseObject({ message: z.string().optional() }).catch({});

export const replayRead = async (wire: FetchFn, named: readonly string[] | undefined, fingerprint: string, context: Record<string, unknown>): Promise<unknown> => {
  // The route replays a write as it does a read: a write goes through an editor.
  if (!(await offeredReads(wire, named)).some((one) => one.fingerprint === fingerprint)) throw new Error(`There is no read "${fingerprint}" here. list_reads says which there are.`);
  const answer = await wire(VEX, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fingerprint, context }) });
  const body: unknown = await answer.json();
  if (!answer.ok) throw new Error(FailedSchema.parse(body).message ?? `The read was refused (${String(answer.status)}).`);
  return body;
};
