import type { Model, Schema } from 'mongoose';
import type { JsonSchema } from './types.js';

/** True when `path` is a hidden path or sits inside one. */
export function isInside(path: string, parents: Iterable<string>): boolean {
  for (const p of parents) {
    if (path === p || path.startsWith(p + '.')) return true;
  }
  return false;
}

/** True when a hidden path sits inside `path` (so reading `path` whole would include it). */
export function containsAny(path: string, children: Iterable<string>): boolean {
  for (const c of children) {
    if (c.startsWith(path + '.')) return true;
  }
  return false;
}

export interface FieldRules {
  readable: string[];
  hidden: string[];
}

/** Works out which paths the agent may read, from the config and the schema. */
export function resolveFields(model: Model<any>, fields?: string[], hidden: string[] = []): FieldRules {
  const schema = model.schema;
  const allHidden = new Set(hidden);
  const explicit = new Set(fields ?? []);

  // Paths declared `select: false` (passwords, tokens) stay hidden unless listed in `fields` on purpose.
  schema.eachPath((path, type) => {
    if ((type as any)?.options?.select === false && !explicit.has(path)) allHidden.add(path);
  });

  let readable: string[];
  if (fields && fields.length > 0) {
    readable = [...new Set(fields)];
  } else {
    readable = [];
    schema.eachPath((path) => {
      if (path === '__v') return;
      readable.push(path);
    });
  }

  readable = readable.filter((p) => !isInside(p, allHidden));
  if (!readable.includes('_id') && !isInside('_id', allHidden) && (!fields || fields.length === 0)) {
    readable.unshift('_id');
  }
  return { readable, hidden: [...allHidden] };
}

/** True when the agent may use `path` in a filter, sort or projection. */
export function canRead(path: string, rules: FieldRules): boolean {
  if (isInside(path, rules.hidden)) return false;
  return rules.readable.some((r) => path === r || path.startsWith(r + '.'));
}

function schemaTypeAt(schema: Schema, path: string): any {
  return (schema as any).path(path);
}

/** JSON Schema for one Mongoose schema path. */
export function pathJsonSchema(schemaType: any, hidden: string[] = [], prefix = ''): JsonSchema {
  if (!schemaType) return {};
  const opts = schemaType.options ?? {};
  const out: JsonSchema = {};
  const instance: string = schemaType.instance ?? '';

  switch (instance) {
    case 'String':
      out.type = 'string';
      if (Array.isArray(opts.enum) && opts.enum.length > 0) out.enum = opts.enum.filter((v: unknown) => typeof v === 'string');
      else if (opts.enum && Array.isArray(opts.enum.values)) out.enum = opts.enum.values;
      if (typeof opts.maxlength === 'number') out.maxLength = opts.maxlength;
      if (typeof opts.minlength === 'number') out.minLength = opts.minlength;
      break;
    case 'Number':
    case 'Double':
      out.type = 'number';
      if (typeof opts.min === 'number') out.minimum = opts.min;
      if (typeof opts.max === 'number') out.maximum = opts.max;
      if (Array.isArray(opts.enum)) out.enum = opts.enum;
      break;
    case 'Int32':
    case 'BigInt':
      out.type = 'integer';
      break;
    case 'Boolean':
      out.type = 'boolean';
      break;
    case 'Date':
      out.type = 'string';
      out.format = 'date-time';
      break;
    case 'ObjectId':
    case 'ObjectID':
      out.type = 'string';
      out.pattern = '^[0-9a-fA-F]{24}$';
      break;
    case 'UUID':
      out.type = 'string';
      out.format = 'uuid';
      break;
    case 'Decimal128':
      out.type = 'string';
      out.description = 'Decimal number as a string';
      break;
    case 'Buffer':
      out.type = 'string';
      break;
    case 'Map':
      out.type = 'object';
      break;
    case 'Embedded':
      Object.assign(out, schemaJsonSchema(schemaType.schema, undefined, hidden, prefix));
      break;
    case 'Array': {
      out.type = 'array';
      if (schemaType.schema) {
        out.items = schemaJsonSchema(schemaType.schema, undefined, hidden, prefix);
      } else {
        const inner = schemaType.embeddedSchemaType ?? schemaType.caster;
        if (inner) out.items = pathJsonSchema(inner, hidden, prefix);
      }
      break;
    }
    default:
      break; // Mixed and unknown types accept anything
  }

  const description = opts.description ?? opts.agentDescription;
  if (typeof description === 'string') {
    out.description = out.description ? `${description} (${out.description})` : description;
  }
  return out;
}

/**
 * JSON Schema for a Mongoose schema or model, limited to `fields` and without `hidden` paths.
 * Useful on its own for structured output ("give me an object shaped like an Order").
 */
export function schemaJsonSchema(
  schemaOrModel: Schema | Model<any>,
  fields?: string[],
  hidden: string[] = [],
  prefix = '',
): JsonSchema {
  const schema: Schema = (schemaOrModel as any).schema && typeof (schemaOrModel as any).modelName === 'string'
    ? (schemaOrModel as Model<any>).schema
    : (schemaOrModel as Schema);

  const root: JsonSchema & { properties: Record<string, JsonSchema>; required: string[] } = {
    type: 'object',
    properties: {},
    required: [],
  };

  const paths: string[] = [];
  schema.eachPath((p) => {
    if (p === '__v') return;
    paths.push(p);
  });

  for (const path of paths) {
    const full = prefix ? `${prefix}.${path}` : path;
    if (isInside(full, hidden)) continue;
    if (fields && fields.length > 0 && !fields.some((f) => path === f || path.startsWith(f + '.') || f.startsWith(path + '.'))) continue;
    const st = schemaTypeAt(schema, path);
    if (st?.options?.select === false && !(fields ?? []).includes(path)) continue;

    // Nested plain objects show up as dotted paths: build the object tree.
    const parts = path.split('.');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i]!;
      node.properties[key] ??= { type: 'object', properties: {}, required: [] } as any;
      node = node.properties[key] as any;
    }
    const leaf = parts[parts.length - 1]!;
    node.properties[leaf] = pathJsonSchema(st, hidden, full);
    if (st?.isRequired === true) node.required.push(leaf);
  }

  prune(root);
  return root;
}

function prune(node: any): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.required) && node.required.length === 0) delete node.required;
  if (node.properties) for (const k of Object.keys(node.properties)) prune(node.properties[k]);
  if (node.items) prune(node.items);
}

/** Short type label for a path, for tool descriptions: `status (string: pending | paid)`. */
export function describePath(model: Model<any>, path: string): string {
  const st = schemaTypeAt(model.schema, path);
  if (!st) return path;
  const s = pathJsonSchema(st);
  let label = (s.format as string) ?? (s.type as string) ?? 'any';
  if (Array.isArray(s.enum) && s.enum.length > 0 && s.enum.length <= 12) label += `: ${s.enum.join(' | ')}`;
  if (s.type === 'array' && s.items && typeof s.items === 'object') {
    const it = s.items as JsonSchema;
    label = `array of ${(it.format as string) ?? (it.type as string) ?? 'any'}`;
  }
  return `${path} (${label})`;
}

/** Removes `hidden` paths from a plain document in place, including inside arrays of subdocuments. */
export function stripPaths(doc: unknown, hidden: string[]): void {
  for (const path of hidden) removePath(doc, path.split('.'));
}

function removePath(node: unknown, parts: string[]): void {
  if (node === null || typeof node !== 'object' || parts.length === 0) return;
  if (Array.isArray(node)) {
    for (const item of node) removePath(item, parts);
    return;
  }
  const [head, ...rest] = parts as [string, ...string[]];
  const obj = node as Record<string, unknown>;
  if (rest.length === 0) {
    delete obj[head];
    return;
  }
  removePath(obj[head], rest);
}

/** Keeps only readable top-level keys, as a second line of defence after the projection. */
export function keepReadable(doc: Record<string, unknown>, rules: FieldRules): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(doc)) {
    if (rules.readable.some((r) => r === key || r.startsWith(key + '.') || key.startsWith(r + '.'))) {
      out[key] = doc[key];
    }
  }
  stripPaths(out, rules.hidden);
  return out;
}
