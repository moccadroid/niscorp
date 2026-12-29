import { z } from 'zod';
import { ActionDefinitionSchema, ActionFragmentSchema, LayoutNodeSchema } from '@niscorp/nova';
import type { ActionDefinition } from '@niscorp/nova';
import { ConfigSchema } from '@niscorp/prism';
import { SequenceSchema, depthRefusal, exceedsDepth } from '@niscorp/strata';
import { MutationDefinitionSchema, QuerySchema, REFRESH_MODES, UpgradedColumnsSchema } from '@niscorp/vex';
import { CREDENTIAL_HEADERS, isHeaderName } from '../identity';
import { GENERATED_ID_PREFIX, keptLayoutNameRefusal } from './app';
import type { NiscApp } from './app';

const seam = z.custom<(...args: never[]) => unknown>((value) => typeof value === 'function', 'expected a function');

// Depth is checked before a recursive schema reads the value: one nested a few
// thousand levels deep would throw RangeError out of the parser instead of
// coming back refused. `abort` keeps the schema from being asked.
const depthChecked = <Schema extends z.ZodType>(schema: Schema): z.ZodPipe<z.ZodUnknown, Schema> =>
  z
    .unknown()
    .refine((value) => !exceedsDepth(value), { message: depthRefusal(), abort: true })
    .pipe(schema);

const strings = z.array(z.string()).readonly();
const record = z.record(z.string(), z.unknown());
const layout = depthChecked(LayoutNodeSchema);

const LayoutVariantSchema = z.object({ action: z.string(), layout }).strict();

const CanvasSeedSchema = z.union([z.string(), z.object({ action: z.string(), input: record.optional(), with: strings.optional() }).strict()]);

const CanvasSchema = z
  .object({
    id: z.string(),
    mode: z.enum(['stack', 'list']).optional(),
    actionLayout: z.union([z.string(), layout]).optional(),
    initial: z.union([CanvasSeedSchema, z.array(CanvasSeedSchema)]).optional(),
    reconcile: z.string().optional(),
  })
  .strict();

const ComponentContractSchema = z.looseObject({ meta: z.looseObject({ description: z.string().optional() }).optional() });

const storedLayoutName = z.string().superRefine((name, ctx) => {
  const refusal = keptLayoutNameRefusal(name);
  if (refusal !== undefined) ctx.addIssue({ code: 'custom', message: refusal });
});

const shippedFragmentId = z.string().refine((id) => !id.startsWith(GENERATED_ID_PREFIX), { message: `an id beginning with "${GENERATED_ID_PREFIX}" is where what somebody generated is kept` });

const shell = {
  canvases: z.array(CanvasSchema),
  layout: layout.optional(),
  layoutStore: z.record(storedLayoutName, layout).optional(),
  fragments: z.record(shippedFragmentId, depthChecked(ActionFragmentSchema)).optional(),
  seeds: seam.optional(),
  components: z.record(z.string(), ComponentContractSchema).optional(),
  inputs: seam.optional(),
};
const ShellManifestSchema = z.object(shell).strict();
const PageManifestSchema = z.object({ ...shell, path: z.string(), params: z.string().optional(), connect: z.literal('press').optional() }).strict();

const entry = { fingerprint: z.string(), intent: z.string().optional(), reach: z.string().optional() };
const ReadEntrySchema = z
  .object({
    ...entry,
    shape: z.unknown().optional(),
    dsl: depthChecked(QuerySchema),
    mapping: depthChecked(ConfigSchema).optional(),
    refresh: z.enum(REFRESH_MODES).optional(),
  })
  .strict();
const WriteEntrySchema = z.object({ ...entry, mutation: depthChecked(MutationDefinitionSchema) }).strict();
const EntriesSchema = z.array(z.union([ReadEntrySchema, WriteEntrySchema]));

const FeatureSchema = z.looseObject({
  name: z.string(),
  tables: z.object({ names: strings, sequences: z.array(SequenceSchema).readonly().optional() }).strict().optional(),
  start: seam,
});

const KeptHeaderSchema = z.string().superRefine((name, ctx) => {
  if (!isHeaderName(name)) ctx.addIssue({ code: 'custom', message: `"${name}" is not a header name` });
  else if (CREDENTIAL_HEADERS.includes(name.toLowerCase())) ctx.addIssue({ code: 'custom', message: `"${name}" says who sent a request, and is never kept for a function` });
});
const VisitorSchema = z.object({ headers: z.array(KeptHeaderSchema).readonly() }).strict();

const ReactionSchema = z.object({ table: z.string(), op: z.enum(['insert', 'update', 'delete']).optional(), run: seam }).strict();

const fields = {
  charter: record,
  assignments: z.record(z.string(), strings).optional(),
  wearable: z.array(strings).readonly().optional(),
  actions: z.record(z.string(), depthChecked(ActionDefinitionSchema)),
  layouts: z.record(z.string(), LayoutVariantSchema).optional(),
  behaviors: z.record(z.string(), record).optional(),
  scope: seam.optional(),
  identity: z.object({ as: z.string().optional(), resolve: seam, tables: z.array(z.string().min(1)).readonly().optional() }).strict().optional(),
  phrases: seam.optional(),
  phraseKeys: z.object({ props: strings.optional(), suffixes: strings.optional(), text: z.boolean().optional() }).strict().optional(),
  features: z.array(FeatureSchema).readonly().optional(),
  entries: EntriesSchema.readonly().optional(),
  views: strings.optional(),
  viewExtensions: strings.optional(),
  resources: z.record(z.string(), z.union([strings, z.looseObject({ entities: strings })])).optional(),
  shell: ShellManifestSchema.optional(),
  pages: z.record(z.string(), PageManifestSchema).optional(),
  grammars: z.array(SequenceSchema).readonly().optional(),
  upgradedColumns: UpgradedColumnsSchema.optional(),
  functions: seam.optional(),
  visitor: VisitorSchema.optional(),
  onSession: seam.optional(),
  runs: seam.optional(),
  reconcilers: z.record(z.string(), seam).optional(),
  reactions: z.array(ReactionSchema).readonly().optional(),
} satisfies Record<keyof NiscApp, z.ZodType>;

const ManifestSchema = z
  .object(fields)
  .strict()
  .superRefine((app, ctx) => {
    const shells = [{ at: ['shell'], shell: app.shell }, ...Object.entries(app.pages ?? {}).map(([name, page]) => ({ at: ['pages', name], shell: page }))];
    for (const { at, shell } of shells) {
      for (const [index, canvas] of (shell?.canvases ?? []).entries()) {
        if (canvas.reconcile === undefined || Object.hasOwn(app.reconcilers ?? {}, canvas.reconcile)) continue;
        ctx.addIssue({ code: 'custom', path: [...at, 'canvases', index, 'reconcile'], message: `"${canvas.reconcile}" is not a reconciler the app hands over in \`reconcilers\`` });
      }
    }
  });

type Issue = z.core.$ZodIssue;
type Place = { path: readonly PropertyKey[]; message: string };

// Of a union's branches, the one reported is the one that got furthest into the
// value before it failed; on a tie, the one with the fewest complaints.
const placesOf = (issue: Issue, under: readonly PropertyKey[]): Place[] => {
  const path = [...under, ...issue.path];
  if (issue.code === 'invalid_key') return [{ path, message: issue.issues[0]?.message ?? issue.message }];
  if (issue.code !== 'invalid_union') return [{ path, message: issue.message }];
  const branches = issue.errors.map((branch) => branch.flatMap((inner) => placesOf(inner, path))).filter((branch) => branch.length > 0);
  const reach = (places: readonly Place[]): number => Math.max(...places.map((place) => place.path.length));
  const closer = (best: Place[], branch: Place[]): Place[] => (reach(branch) > reach(best) || (reach(branch) === reach(best) && branch.length < best.length) ? branch : best);
  const [first, ...others] = branches;
  return first === undefined ? [{ path, message: issue.message }] : others.reduce(closer, first);
};

const misfitsOf = (error: z.ZodError, under: readonly PropertyKey[], whole: string): string[] =>
  error.issues.flatMap((issue) => placesOf(issue, under)).map((place) => `${place.path.map(String).join('.') || whole}: ${place.message}`);

export const manifestMisfits = (app: unknown): string[] => {
  const parsed = ManifestSchema.safeParse(app);
  return parsed.success ? [] : misfitsOf(parsed.error, [], '(the manifest)');
};

export const entryMisfits = (entries: unknown): string[] => {
  const parsed = EntriesSchema.safeParse(entries);
  return parsed.success ? [] : misfitsOf(parsed.error, ['entries'], 'entries');
};

// A class instance is not data and stays unfrozen: a kit hands a component's
// props over as a zod schema, which fills itself in as it is used.
const isData = (value: object): boolean => {
  if (Array.isArray(value)) return true;
  const made: unknown = Object.getPrototypeOf(value);
  return made === Object.prototype || made === null;
};

export const freezeDeep = (data: unknown): void => {
  const seen = new Set<object>();
  const pending: unknown[] = [data];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null || !isData(value) || seen.has(value)) continue;
    seen.add(value);
    Object.freeze(value);
    for (const inner of Object.values(value)) pending.push(inner);
  }
};

// Hidden in every JSON schema that zod makes, as an action's `input` is. No check of an action reads it.
const SCHEMA_MAKER = '~standard';

const unchanging = new WeakSet<ActionDefinition>();

// Whether nothing in it can ever read differently. `freezeDeep` leaves such
// things behind: a class instance, a getter, what a hidden property holds.
const isUnchanging = (definition: ActionDefinition): boolean => {
  if (unchanging.has(definition)) return true;
  const seen = new Set<object>();
  const pending: unknown[] = [definition];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'function') return false;
    if (typeof value !== 'object' || value === null || seen.has(value)) continue;
    if (!Object.isFrozen(value) || !isData(value) || (Array.isArray(value) && Object.getPrototypeOf(value) !== Array.prototype)) return false;
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (property === undefined || !('value' in property)) return false;
      if (key === SCHEMA_MAKER && !property.enumerable) continue;
      pending.push(property.value);
    }
  }
  unchanging.add(definition);
  return true;
};

// Kept only where `find` was asked of the definition itself: that it cannot change does not say that any check has passed it.
export const keptOfFrozen = <Found>(find: (definition: ActionDefinition) => Found): ((definition: ActionDefinition) => Found) => {
  const kept = new WeakMap<ActionDefinition, { found: Found }>();
  return (definition) => {
    const known = kept.get(definition);
    if (known !== undefined) return known.found;
    const found = find(definition);
    // The types rule out a definition that is no object; a set read from rows can still hold one.
    if (typeof definition !== 'object' || definition === null) return found;
    if (isUnchanging(definition)) kept.set(definition, { found });
    return found;
  };
};

// Of a document read from rows, whose own objects may be somebody else's too.
export const frozenCopy = <Document>(document: Document): Document => {
  const copy = structuredClone(document);
  freezeDeep(copy);
  return copy;
};

export const receiveManifest = (app: NiscApp): void => {
  // The `satisfies` fails the build where the schema reads a field more
  // narrowly than `NiscApp` declares it, which would otherwise refuse a boot.
  const misfits = manifestMisfits(app satisfies z.input<typeof ManifestSchema>);
  if (misfits.length > 0) throw new Error(['The manifest does not parse — refusing to serve:', ...misfits.map((misfit) => `  ${misfit}`)].join('\n'));
  freezeDeep(app);
};
