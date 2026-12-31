import { AgentToolError } from './errors.js';
import { canRead, type FieldRules } from './fields.js';

export interface Limits {
  maxRegexLength: number;
  maxListLength: number;
  maxDepth: number;
}

const COMPARISON_OPS = new Set(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte']);
const LIST_OPS = new Set(['$in', '$nin', '$all']);
const FIELD_OPS = new Set([
  ...COMPARISON_OPS,
  ...LIST_OPS,
  '$exists',
  '$regex',
  '$options',
  '$not',
  '$elemMatch',
  '$size',
  '$type',
]);
const LOGICAL_OPS = new Set(['$and', '$or', '$nor']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
}

function isPrimitive(v: unknown): boolean {
  return v === null || ['string', 'number', 'boolean'].includes(typeof v) || v instanceof Date;
}

/**
 * Checks a filter written by the agent and returns a clean copy.
 * Only readable fields and a small set of query operators are allowed:
 * `$where`, `$expr`, `$function`, `$text`, `$jsonSchema` and anything else that runs code
 * or reaches other collections is rejected.
 */
export function sanitizeFilter(
  filter: unknown,
  rules: FieldRules,
  limits: Limits,
  depth = 0,
  prefix = '',
): Record<string, unknown> {
  if (filter === undefined || filter === null) return {};
  if (!isPlainObject(filter)) throw new AgentToolError('filter must be an object');
  if (depth > limits.maxDepth) throw new AgentToolError('filter is nested too deeply');

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key.startsWith('$')) {
      if (!LOGICAL_OPS.has(key)) throw new AgentToolError(`operator ${key} is not allowed at this level`);
      if (!Array.isArray(value) || value.length === 0) throw new AgentToolError(`${key} needs a non-empty array`);
      if (value.length > limits.maxListLength) throw new AgentToolError(`${key} has too many entries`);
      out[key] = value.map((v) => sanitizeFilter(v, rules, limits, depth + 1, prefix));
      continue;
    }
    const path = prefix ? `${prefix}.${key}` : key;
    if (!canRead(path, rules)) throw new AgentToolError(`field "${path}" is not available`);
    out[key] = sanitizeCondition(value, path, rules, limits, depth + 1);
  }
  return out;
}

function sanitizeCondition(value: unknown, path: string, rules: FieldRules, limits: Limits, depth: number): unknown {
  if (isPrimitive(value)) return value;
  if (Array.isArray(value)) return sanitizeList(value, path, limits);
  if (!isPlainObject(value)) throw new AgentToolError(`unsupported value for "${path}"`);

  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every((k) => k.startsWith('$'))) {
    // Matching a whole subdocument could probe hidden child fields, so only operators are accepted.
    throw new AgentToolError(`"${path}" must be a plain value or an object of operators like {"$gt": 5}`);
  }
  if (depth > limits.maxDepth) throw new AgentToolError('filter is nested too deeply');

  const out: Record<string, unknown> = {};
  for (const op of keys) {
    const v = value[op];
    if (!FIELD_OPS.has(op)) throw new AgentToolError(`operator ${op} is not allowed`);
    if (COMPARISON_OPS.has(op)) {
      if (!isPrimitive(v)) throw new AgentToolError(`${op} on "${path}" needs a plain value`);
      out[op] = v;
    } else if (LIST_OPS.has(op)) {
      if (!Array.isArray(v)) throw new AgentToolError(`${op} on "${path}" needs an array`);
      out[op] = sanitizeList(v, path, limits);
    } else if (op === '$exists') {
      if (typeof v !== 'boolean') throw new AgentToolError('$exists needs true or false');
      out[op] = v;
    } else if (op === '$regex') {
      if (typeof v !== 'string') throw new AgentToolError('$regex needs a string pattern');
      if (v.length > limits.maxRegexLength) throw new AgentToolError(`$regex pattern is longer than ${limits.maxRegexLength} characters`);
      try {
        new RegExp(v);
      } catch {
        throw new AgentToolError('$regex pattern is not valid');
      }
      out[op] = v;
    } else if (op === '$options') {
      if (typeof v !== 'string' || !/^[imsx]{0,4}$/.test(v)) throw new AgentToolError('$options may only use i, m, s and x');
      out[op] = v;
    } else if (op === '$size') {
      if (!Number.isInteger(v) || (v as number) < 0) throw new AgentToolError('$size needs a whole number');
      out[op] = v;
    } else if (op === '$type') {
      if (typeof v !== 'string' && typeof v !== 'number') throw new AgentToolError('$type needs a type name');
      out[op] = v;
    } else if (op === '$not') {
      out[op] = sanitizeCondition(v, path, rules, limits, depth + 1);
    } else if (op === '$elemMatch') {
      if (!isPlainObject(v)) throw new AgentToolError('$elemMatch needs an object');
      const allOps = Object.keys(v).every((k) => k.startsWith('$') && !LOGICAL_OPS.has(k));
      out[op] = allOps
        ? sanitizeCondition(v, path, rules, limits, depth + 1)
        : sanitizeFilter(v, rules, limits, depth + 1, path);
    }
  }
  if ('$options' in out && !('$regex' in out)) throw new AgentToolError('$options only works with $regex');
  return out;
}

function sanitizeList(list: unknown[], path: string, limits: Limits): unknown[] {
  if (list.length > limits.maxListLength) throw new AgentToolError(`list for "${path}" has more than ${limits.maxListLength} values`);
  for (const item of list) {
    if (!isPrimitive(item)) throw new AgentToolError(`list for "${path}" may only hold plain values`);
  }
  return [...list];
}

/** Turns `{ total: "desc", createdAt: 1 }` into a clean Mongo sort on readable fields. */
export function sanitizeSort(sort: unknown, rules: FieldRules, extraFields: Iterable<string> = []): Record<string, 1 | -1> | undefined {
  if (sort === undefined || sort === null) return undefined;
  if (!isPlainObject(sort)) throw new AgentToolError('sort must be an object like {"createdAt": -1}');
  const extra = new Set(extraFields);
  const out: Record<string, 1 | -1> = {};
  const entries = Object.entries(sort);
  if (entries.length > 4) throw new AgentToolError('sort can use at most 4 fields');
  for (const [key, dir] of entries) {
    if (key.startsWith('$')) throw new AgentToolError('sort keys must be field names');
    if (!extra.has(key) && !canRead(key, rules)) throw new AgentToolError(`field "${key}" is not available`);
    if (dir === 1 || dir === 'asc' || dir === 'ascending') out[key] = 1;
    else if (dir === -1 || dir === 'desc' || dir === 'descending') out[key] = -1;
    else throw new AgentToolError(`sort direction for "${key}" must be 1, -1, "asc" or "desc"`);
  }
  return out;
}

/** Builds an inclusion projection from the fields the agent asked for, or all readable fields. */
export function buildProjection(requested: unknown, rules: FieldRules): Record<string, 1> {
  let fields: string[];
  if (requested === undefined || requested === null) {
    fields = rules.readable;
  } else {
    if (!Array.isArray(requested) || !requested.every((f) => typeof f === 'string')) {
      throw new AgentToolError('fields must be an array of field names');
    }
    for (const f of requested as string[]) {
      if (!canRead(f, rules)) throw new AgentToolError(`field "${f}" is not available`);
    }
    fields = requested as string[];
  }
  const projection: Record<string, 1> = {};
  // Drop a path when its parent is also selected: MongoDB rejects overlapping paths.
  for (const f of fields) {
    if (fields.some((other) => other !== f && f.startsWith(other + '.'))) continue;
    projection[f] = 1;
  }
  if (canRead('_id', rules)) projection._id = 1;
  else (projection as Record<string, 0 | 1>)._id = 0;
  return projection;
}

/** Checks that a scope filter has no missing values, so a bug never widens it to "everything". */
export function assertScope(scope: unknown, model: string): Record<string, unknown> {
  if (!isPlainObject(scope)) throw new AgentToolError(`scope for ${model} did not return a filter object`, { internal: true });
  if (Object.keys(scope).length === 0) throw new AgentToolError(`scope for ${model} returned an empty filter`, { internal: true });
  const walk = (v: unknown, where: string): void => {
    if (v === undefined || v === null) throw new AgentToolError(`scope for ${model} has no value for "${where}"`, { internal: true });
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
    else if (isPlainObject(v) && !isObjectIdLike(v)) for (const [k, x] of Object.entries(v)) walk(x, where ? `${where}.${k}` : k);
  };
  walk(scope, '');
  return scope;
}

function isObjectIdLike(v: Record<string, unknown>): boolean {
  return (v as any)._bsontype === 'ObjectId' || (v as any)._bsontype === 'ObjectID' || (v as any)._bsontype === 'UUID';
}

/** Combines the trusted scope with the agent's filter so the agent can never override it. */
export function withScope(scope: Record<string, unknown> | undefined, filter: Record<string, unknown>): Record<string, unknown> {
  const parts = [scope, filter].filter((p): p is Record<string, unknown> => !!p && Object.keys(p).length > 0);
  if (parts.length === 0) return {};
  if (parts.length === 1) return parts[0]!;
  return { $and: parts };
}
