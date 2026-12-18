import { z } from 'zod';

export const NormalizedTypeSchema = z.enum([
  'string', 'number', 'boolean', 'date', 'timestamp',
  'uuid', 'json', 'array', 'vector', 'unknown',
]);

export const FieldSchemaSchema = z.object({
  name: z.string(),
  type: z.string(),
  normalizedType: NormalizedTypeSchema,
  nullable: z.boolean(),
  primaryKey: z.boolean(),
  defaultValue: z.unknown().optional(),
  description: z.string().optional(),
  vectorDimensions: z.number().int().positive().optional(),
});

export const RelationSchemaSchema = z.object({
  type: z.enum(['hasOne', 'hasMany', 'belongsTo']),
  entity: z.string(),
  // `localFields[i]` pairs with `foreignFields[i]`, in the key's own order: a
  // composite foreign key is one relation with several pairs.
  localFields: z.array(z.string()).min(1),
  foreignFields: z.array(z.string()).min(1),
});

export const IndexSchemaSchema = z.object({
  name: z.string(),
  fields: z.array(z.string()),
  unique: z.boolean(),
  type: z.enum(['btree', 'hash', 'gin', 'gist', 'ivfflat', 'hnsw', 'other']),
});

export const EntitySchemaSchema = z.object({
  name: z.string(),
  table: z.string(),
  description: z.string().optional(),
  fields: z.array(FieldSchemaSchema),
  relations: z.array(RelationSchemaSchema),
  indexes: z.array(IndexSchemaSchema),
  rowCount: z.number().optional(),
  view: z.object({ reads: z.array(z.string()), outside: z.array(z.string()).optional() }).optional(),
});

const WriteOpSchema = z.enum(['insert', 'update', 'delete']);

// What a write to a table does besides what its statement says.
export const WriteEffectsSchema = z.object({
  // May change rows other than the ones the statement answers with: a trigger, a cascade.
  spreads: z.array(WriteOpSchema),
  // The columns a trigger may give another value before the row is written.
  rewrites: z.object({ insert: z.array(z.string()), update: z.array(z.string()) }),
  // Columns in which two texts can be spelled differently and count as one.
  loose: z.array(z.string()),
  // Whether the database tells \`vex_changes\` of each write to the table.
  told: z.boolean().optional(),
  // A partition or inheritance child and its parent: the rows of one are rows of the other.
  sharesRowsWith: z.array(z.string()).optional(),
  // By write, the tables its triggers name and the writes they make there, so a read straight after it shows what they
  // wrote. A hint: the database still tells of every table a transaction wrote.
  triggers: z.partialRecord(WriteOpSchema, z.array(z.object({ table: z.string(), writes: z.array(WriteOpSchema) }))).optional(),
  // The writes that fire a trigger vex cannot read.
  unread: z.array(WriteOpSchema).optional(),
});

export const DatabaseSchemaSchema = z.object({
  entities: z.array(EntitySchemaSchema),
  namespace: z.string().optional(),
  // By table. An adapter that leaves it out has every reactive read of a written table asked again.
  effects: z.record(z.string(), WriteEffectsSchema).optional(),
});

export type NormalizedType = z.infer<typeof NormalizedTypeSchema>;
export type FieldSchema = z.infer<typeof FieldSchemaSchema>;
export type RelationSchema = z.infer<typeof RelationSchemaSchema>;
export type IndexSchema = z.infer<typeof IndexSchemaSchema>;
export type EntitySchema = z.infer<typeof EntitySchemaSchema>;
export type WriteOp = z.infer<typeof WriteOpSchema>;
export type WriteEffects = z.infer<typeof WriteEffectsSchema>;
export type DatabaseSchema = z.infer<typeof DatabaseSchemaSchema>;
