import { AgentToolError } from './errors.js';
import { canRead, type FieldRules } from './fields.js';
import { sanitizeFilter, sanitizeSort, type Limits } from './sanitize.js';

const STAGES = new Set(['$match', '$group', '$sort', '$limit', '$skip', '$count', '$project', '$unwind', '$sortByCount']);
const ACCUMULATORS = new Set([
  '$sum', '$avg', '$min', '$max', '$first', '$last', '$push', '$addToSet', '$count', '$stdDevPop', '$stdDevSamp',
]);
/** Expression operators that run code or read other collections. */
const BLOCKED_EXPRESSIONS = new Set([
  '$function', '$accumulator', '$where', '$lookup', '$graphLookup', '$unionWith', '$out', '$merge', '$documents',
  '$jsonSchema', '$getField', '$setField', '$unsetField', '$rand', '$sampleRate',
]);

export interface PipelineLimits extends Limits {
  maxStages: number;
  maxLimit: number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
}

/** Checks an aggregation expression: field references must be readable, no code-running operators. */
function checkExpression(expr: unknown, rules: FieldRules, depth = 0): void {
  if (depth > 12) throw new AgentToolError('expression is nested too deeply');
  if (typeof expr === 'string') {
    if (expr.startsWith('$$')) return; // variables such as $$NOW or $$this
    if (expr.startsWith('$')) {
      const path = expr.slice(1);
      if (!canRead(path, rules)) throw new AgentToolError(`field "${path}" is not available`);
    }
    return;
  }
  if (Array.isArray(expr)) {
    for (const e of expr) checkExpression(e, rules, depth + 1);
    return;
  }
  if (isPlainObject(expr)) {
    for (const [k, v] of Object.entries(expr)) {
      if (BLOCKED_EXPRESSIONS.has(k)) throw new AgentToolError(`operator ${k} is not allowed`);
      checkExpression(v, rules, depth + 1);
    }
  }
}

/**
 * Checks an aggregation pipeline written by the agent. Only read-only stages that stay
 * inside this collection are allowed: $match, $group, $sort, $limit, $skip, $count,
 * $project, $unwind and $sortByCount. Field names are tracked stage by stage, so after a
 * $group only the group's output fields can be used.
 */
export function sanitizePipeline(pipeline: unknown, start: FieldRules, limits: PipelineLimits): Record<string, unknown>[] {
  if (!Array.isArray(pipeline)) throw new AgentToolError('pipeline must be an array of stages');
  if (pipeline.length === 0) throw new AgentToolError('pipeline is empty');
  if (pipeline.length > limits.maxStages) throw new AgentToolError(`pipeline can have at most ${limits.maxStages} stages`);

  let rules: FieldRules = start;
  const out: Record<string, unknown>[] = [];

  for (const stage of pipeline) {
    if (!isPlainObject(stage) || Object.keys(stage).length !== 1) {
      throw new AgentToolError('each stage must be an object with exactly one operator, like {"$match": {...}}');
    }
    const [op, body] = Object.entries(stage)[0]!;
    if (!STAGES.has(op)) throw new AgentToolError(`stage ${op} is not allowed`);

    switch (op) {
      case '$match':
        out.push({ $match: sanitizeFilter(body, rules, limits) });
        break;
      case '$sort': {
        const sort = sanitizeSort(body, rules);
        if (!sort || Object.keys(sort).length === 0) throw new AgentToolError('$sort needs at least one field');
        out.push({ $sort: sort });
        break;
      }
      case '$limit':
        if (!Number.isInteger(body) || (body as number) < 1) throw new AgentToolError('$limit needs a positive whole number');
        out.push({ $limit: Math.min(body as number, limits.maxLimit) });
        break;
      case '$skip':
        if (!Number.isInteger(body) || (body as number) < 0 || (body as number) > 10_000) {
          throw new AgentToolError('$skip needs a whole number from 0 to 10000');
        }
        out.push({ $skip: body });
        break;
      case '$count':
        if (typeof body !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(body)) throw new AgentToolError('$count needs a simple field name');
        out.push({ $count: body });
        rules = { readable: [body], hidden: [] };
        break;
      case '$unwind': {
        const path = typeof body === 'string' ? body : isPlainObject(body) ? body.path : undefined;
        if (typeof path !== 'string' || !path.startsWith('$')) throw new AgentToolError('$unwind needs a field path like "$items"');
        if (!canRead(path.slice(1), rules)) throw new AgentToolError(`field "${path.slice(1)}" is not available`);
        const clean: Record<string, unknown> = { path };
        if (isPlainObject(body) && typeof body.preserveNullAndEmptyArrays === 'boolean') {
          clean.preserveNullAndEmptyArrays = body.preserveNullAndEmptyArrays;
        }
        out.push({ $unwind: clean });
        break;
      }
      case '$sortByCount':
        checkExpression(body, rules);
        out.push({ $sortByCount: body });
        rules = { readable: ['_id', 'count'], hidden: [] };
        break;
      case '$group': {
        if (!isPlainObject(body) || !('_id' in body)) throw new AgentToolError('$group needs an _id');
        const outputs: string[] = [];
        for (const [key, value] of Object.entries(body)) {
          if (key === '_id') {
            checkExpression(value, rules);
            outputs.push('_id');
            continue;
          }
          if (key.startsWith('$') || key.includes('.')) throw new AgentToolError(`"${key}" is not a valid output name`);
          if (!isPlainObject(value) || Object.keys(value).length !== 1) {
            throw new AgentToolError(`"${key}" needs one accumulator such as {"$sum": "$total"}`);
          }
          const [acc, arg] = Object.entries(value)[0]!;
          if (!ACCUMULATORS.has(acc)) throw new AgentToolError(`accumulator ${acc} is not allowed`);
          checkExpression(arg, rules);
          outputs.push(key);
        }
        out.push({ $group: body });
        rules = { readable: outputs, hidden: [] };
        break;
      }
      case '$project': {
        if (!isPlainObject(body) || Object.keys(body).length === 0) throw new AgentToolError('$project needs fields');
        const kept: string[] = [];
        let exclusion = false;
        for (const [key, value] of Object.entries(body)) {
          if (key.startsWith('$')) throw new AgentToolError(`"${key}" is not a valid field name`);
          if (value === 0 || value === false) {
            exclusion = true;
            continue;
          }
          if (value === 1 || value === true) {
            if (!canRead(key, rules)) throw new AgentToolError(`field "${key}" is not available`);
          } else {
            checkExpression(value, rules);
          }
          kept.push(key);
        }
        if (exclusion && kept.length > 0 && !(kept.length === 1 && kept[0] === '_id')) {
          // MongoDB itself rejects mixing, but say it plainly.
          if (kept.some((k) => k !== '_id')) throw new AgentToolError('$project cannot mix including and excluding fields');
        }
        out.push({ $project: body });
        if (!exclusion) {
          if (!('_id' in body)) kept.push('_id');
          rules = { readable: kept, hidden: rules.hidden };
        } else {
          const removed = Object.keys(body).filter((k) => body[k] === 0 || body[k] === false);
          rules = { readable: rules.readable.filter((r) => !removed.includes(r)), hidden: rules.hidden };
        }
        break;
      }
    }
  }
  return out;
}
