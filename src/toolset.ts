import type { Model } from 'mongoose';
import { AgentToolError, agentMessage } from './errors.js';
import { canRead, describePath, isInside, keepReadable, pathJsonSchema, resolveFields, stripPaths, type FieldRules } from './fields.js';
import { sanitizePipeline } from './pipeline.js';
import { assertScope, buildProjection, sanitizeFilter, sanitizeSort, withScope, type Limits } from './sanitize.js';
import type { AgentTool, AgentToolsOptions, AgentToolset, JsonSchema, ModelToolConfig, Operation } from './types.js';

const READ_OPS: Operation[] = ['find', 'get', 'count', 'aggregate'];
const ALL_OPS: Operation[] = [...READ_OPS, 'create', 'update'];

function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Turns ObjectIds, Dates and Decimal128 values into plain JSON. */
function toJson<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && v.$numberDecimal !== undefined ? v.$numberDecimal : v)),
  );
}

function intInRange(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value)) throw new AgentToolError(`${name} must be a whole number`);
  const n = value as number;
  if (n < min) throw new AgentToolError(`${name} must be at least ${min}`);
  return Math.min(n, max);
}

function checkInput(input: unknown, allowed: string[], tool: string): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (!isPlainObject(input)) throw new AgentToolError(`${tool} expects an object`);
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new AgentToolError(`${tool} does not take "${key}"; it takes ${allowed.join(', ')}`);
  }
  return input;
}

/** Casts a filter to the schema types (ObjectId, Date...), as Model.find would, for use in $match. */
function castFilter(model: Model<any>, filter: Record<string, unknown>): Record<string, unknown> {
  if (Object.keys(filter).length === 0) return filter;
  const query = (model as any).find?.();
  if (query && typeof query.cast === 'function') return query.cast(model, filter);
  return filter;
}

/**
 * Builds tools that let an AI agent read (and, if you allow it, write) your Mongoose models
 * within the limits you set. The rules are enforced in code on every call, never left to the prompt.
 *
 * ```ts
 * const toolset = createAgentTools({
 *   models: [{ model: Order, scope: (ctx) => ({ shopId: ctx.shopId }), hidden: ['cardToken'] }],
 * });
 * await toolset.call('order_find', { filter: { status: 'paid' }, limit: 5 }, { shopId });
 * ```
 */
export function createAgentTools<Ctx = unknown>(options: AgentToolsOptions<Ctx>): AgentToolset<Ctx> {
  if (!options || !Array.isArray(options.models) || options.models.length === 0) {
    throw new Error('createAgentTools needs at least one model');
  }
  const limits: Limits = {
    maxRegexLength: options.maxRegexLength ?? 100,
    maxListLength: options.maxListLength ?? 100,
    maxDepth: 6,
  };
  const maxStages = options.maxPipelineStages ?? 10;

  const tools: AgentTool<Ctx>[] = [];
  for (const config of options.models) tools.push(...buildModelTools(config, limits, maxStages, options));

  const names = new Set<string>();
  for (const t of tools) {
    if (names.has(t.name)) throw new Error(`two tools are named "${t.name}"; set a different "name" on one of the models`);
    names.add(t.name);
  }

  const byName = new Map(tools.map((t) => [t.name, t]));
  return {
    tools,
    get: (name) => byName.get(name),
    async call(name, input, context) {
      const tool = byName.get(name);
      if (!tool) throw new AgentToolError(`unknown tool "${name}"`);
      return tool.execute(input, context);
    },
  };
}

function buildModelTools<Ctx>(
  config: ModelToolConfig<Ctx>,
  limits: Limits,
  maxStages: number,
  options: AgentToolsOptions<Ctx>,
): AgentTool<Ctx>[] {
  const { model } = config;
  if (!model || typeof model.find !== 'function' || !model.schema) {
    throw new Error('each entry in models needs a Mongoose model');
  }
  const modelName = model.modelName;
  const prefix = config.name ?? snakeCase(modelName);
  if (!/^[a-z][a-z0-9_]*$/.test(prefix)) throw new Error(`tool name prefix "${prefix}" must be snake_case letters and digits`);

  const rules: FieldRules = resolveFields(model, config.fields, config.hidden ?? []);
  if (rules.readable.length === 0) throw new Error(`${modelName} has no readable fields`);
  const operations = config.operations ?? READ_OPS;
  for (const op of operations) {
    if (!ALL_OPS.includes(op)) {
      throw new Error(`${modelName}: unknown operation "${String(op)}". mongoose-agent-tools never deletes documents, so there is no delete operation.`);
    }
  }
  for (const p of config.writable ?? []) {
    if (isInside(p, rules.hidden)) throw new Error(`${modelName}: "${p}" is both writable and hidden`);
  }
  const writable = (config.writable ?? []).filter((p) => !isInside(p, rules.hidden));
  if ((operations.includes('create') || operations.includes('update')) && writable.length === 0) {
    throw new Error(`${modelName}: create and update need a "writable" list of fields`);
  }

  const maxLimit = config.maxLimit ?? 50;
  const defaultLimit = Math.min(config.defaultLimit ?? 20, maxLimit);
  const maxTimeMS = config.maxTimeMS ?? 5000;
  const fieldList = rules.readable.map((p) => describePath(model, p)).join(', ');
  const about = config.description ? `${config.description.trim()} ` : '';
  const scoped = config.scope ? ' Results are limited to the current user\'s data automatically.' : '';

  async function getScope(context: Ctx): Promise<Record<string, unknown> | undefined> {
    if (!config.scope) return undefined;
    const scope = await config.scope(context);
    return assertScope(scope, modelName);
  }

  function project(doc: unknown): Record<string, unknown> {
    const json = toJson(doc) as Record<string, unknown>;
    return keepReadable(json, rules);
  }

  function wrap(
    operation: Operation,
    name: string,
    description: string,
    inputSchema: JsonSchema,
    run: (input: unknown, ctx: Ctx) => Promise<{ result: unknown; count?: number }>,
  ): AgentTool<Ctx> {
    return {
      name,
      description,
      inputSchema,
      model: modelName,
      operation,
      readOnly: READ_OPS.includes(operation),
      async execute(input, context) {
        const started = Date.now();
        try {
          const { result, count } = await run(input, context);
          await options.audit?.({
            tool: name, model: modelName, operation, input, context, ok: true,
            durationMs: Date.now() - started, ...(count !== undefined ? { resultCount: count } : {}),
          });
          return result;
        } catch (error) {
          const message = agentMessage(error);
          await options.audit?.({
            tool: name, model: modelName, operation, input, context, ok: false,
            error: error instanceof Error ? error.message : String(error), durationMs: Date.now() - started,
          });
          throw new AgentToolError(message, { cause: error });
        }
      },
    };
  }

  const filterSchema: JsonSchema = {
    type: 'object',
    description:
      `MongoDB-style filter on these fields: ${rules.readable.join(', ')}. ` +
      'Use plain values for equality, or operators: $eq $ne $gt $gte $lt $lte $in $nin $all $exists $regex $options $not $elemMatch $size, ' +
      'and $and $or $nor to combine. Dates are ISO strings.',
    additionalProperties: true,
  };
  const fieldsSchema: JsonSchema = {
    type: 'array',
    items: { type: 'string', enum: rules.readable },
    description: 'Fields to return. Leave out to return all available fields.',
  };
  const sortSchema: JsonSchema = {
    type: 'object',
    description: 'Sort order, for example {"createdAt": "desc"}. Values: "asc", "desc", 1 or -1.',
    additionalProperties: { anyOf: [{ type: 'string', enum: ['asc', 'desc'] }, { type: 'integer', enum: [1, -1] }] },
  };
  const idType = pathJsonSchema((model.schema as any).path('_id'));
  const idSchema: JsonSchema = { ...(Object.keys(idType).length ? idType : { type: 'string' }), description: `The ${modelName} _id` };

  const out: AgentTool<Ctx>[] = [];

  if (operations.includes('find')) {
    out.push(
      wrap(
        'find',
        `${prefix}_find`,
        `${about}Search ${modelName} documents. Fields: ${fieldList}. Returns at most ${maxLimit} documents per call (default ${defaultLimit}); use skip to page.${scoped}`,
        {
          type: 'object',
          properties: {
            filter: filterSchema,
            fields: fieldsSchema,
            sort: sortSchema,
            limit: { type: 'integer', minimum: 1, maximum: maxLimit, description: `Default ${defaultLimit}` },
            skip: { type: 'integer', minimum: 0, maximum: 10000 },
          },
          additionalProperties: false,
        },
        async (raw, ctx) => {
          const input = checkInput(raw, ['filter', 'fields', 'sort', 'limit', 'skip'], `${prefix}_find`);
          const filter = sanitizeFilter(input.filter, rules, limits);
          const projection = buildProjection(input.fields, rules);
          const sort = sanitizeSort(input.sort, rules);
          const limit = intInRange(input.limit, 'limit', 1, maxLimit, defaultLimit);
          const skip = intInRange(input.skip, 'skip', 0, 10_000, 0);
          const scope = await getScope(ctx);
          const docs: unknown[] = await model
            .find(withScope(scope, filter), projection, { ...(sort ? { sort } : {}), limit: limit + 1, skip, maxTimeMS })
            .lean()
            .exec();
          const hasMore = docs.length > limit;
          const results = docs.slice(0, limit).map(project);
          return { result: { results, count: results.length, skip, hasMore }, count: results.length };
        },
      ),
    );
  }

  if (operations.includes('get')) {
    out.push(
      wrap(
        'get',
        `${prefix}_get`,
        `${about}Get one ${modelName} by its _id. Fields: ${fieldList}.${scoped}`,
        { type: 'object', properties: { id: idSchema, fields: fieldsSchema }, required: ['id'], additionalProperties: false },
        async (raw, ctx) => {
          const input = checkInput(raw, ['id', 'fields'], `${prefix}_get`);
          if (typeof input.id !== 'string' && typeof input.id !== 'number') throw new AgentToolError('id is required');
          const projection = buildProjection(input.fields, rules);
          const scope = await getScope(ctx);
          const doc = await model.findOne(withScope(scope, { _id: input.id }), projection, { maxTimeMS }).lean().exec();
          if (!doc) throw new AgentToolError(`no ${modelName} with id ${String(input.id)}`);
          return { result: project(doc), count: 1 };
        },
      ),
    );
  }

  if (operations.includes('count')) {
    out.push(
      wrap(
        'count',
        `${prefix}_count`,
        `${about}Count ${modelName} documents that match a filter.${scoped}`,
        { type: 'object', properties: { filter: filterSchema }, additionalProperties: false },
        async (raw, ctx) => {
          const input = checkInput(raw, ['filter'], `${prefix}_count`);
          const filter = sanitizeFilter(input.filter, rules, limits);
          const scope = await getScope(ctx);
          const count = await model.countDocuments(withScope(scope, filter), { maxTimeMS }).exec();
          return { result: { count }, count };
        },
      ),
    );
  }

  if (operations.includes('aggregate')) {
    out.push(
      wrap(
        'aggregate',
        `${prefix}_aggregate`,
        `${about}Run a read-only aggregation on ${modelName} for totals and breakdowns. Stages allowed: $match $group $sort $limit $skip $count $project $unwind $sortByCount. ` +
          `Fields: ${fieldList}. Returns at most ${maxLimit} rows.${scoped}`,
        {
          type: 'object',
          properties: {
            pipeline: {
              type: 'array',
              items: { type: 'object' },
              maxItems: maxStages,
              description: 'Aggregation stages, for example [{"$match": {"status": "paid"}}, {"$group": {"_id": "$status", "total": {"$sum": "$total"}}}]',
            },
          },
          required: ['pipeline'],
          additionalProperties: false,
        },
        async (raw, ctx) => {
          const input = checkInput(raw, ['pipeline'], `${prefix}_aggregate`);
          const stages = sanitizePipeline(input.pipeline, rules, { ...limits, maxStages, maxLimit });
          const scope = await getScope(ctx);
          const pipeline: Record<string, unknown>[] = [];
          if (scope) pipeline.push({ $match: castFilter(model, scope) });
          pipeline.push({ $project: buildProjection(undefined, rules) });
          if (rules.hidden.length > 0) {
            const inside = rules.hidden.filter((h) => rules.readable.some((r) => h.startsWith(r + '.')));
            if (inside.length > 0) pipeline.push({ $unset: inside });
          }
          for (const stage of stages) {
            if ('$match' in stage) pipeline.push({ $match: castFilter(model, stage.$match as Record<string, unknown>) });
            else pipeline.push(stage);
          }
          pipeline.push({ $limit: maxLimit });
          const rows: unknown[] = await model.aggregate(pipeline as any[]).option({ maxTimeMS }).exec();
          const results = toJson(rows) as Record<string, unknown>[];
          for (const row of results) stripPaths(row, rules.hidden);
          return { result: { results, count: results.length }, count: results.length };
        },
      ),
    );
  }

  const writableSchema = () => {
    const properties: Record<string, JsonSchema> = {};
    for (const p of writable) properties[p] = pathJsonSchema((model.schema as any).path(p));
    return { type: 'object', properties, additionalProperties: false } as JsonSchema;
  };

  function checkWrite(values: unknown, scope: Record<string, unknown> | undefined): Record<string, unknown> {
    if (!isPlainObject(values) || Object.keys(values).length === 0) throw new AgentToolError('give at least one field to set');
    const scopeKeys = scope ? Object.keys(scope) : [];
    for (const [key, value] of Object.entries(values)) {
      if (key.startsWith('$')) throw new AgentToolError(`"${key}" is not a field name`);
      if (!writable.includes(key)) throw new AgentToolError(`field "${key}" cannot be changed; allowed: ${writable.join(', ')}`);
      if (scopeKeys.some((s) => s === key || s.startsWith(key + '.') || key.startsWith(s + '.'))) {
        throw new AgentToolError(`field "${key}" cannot be changed`);
      }
      if (value === null || value === undefined) {
        throw new AgentToolError(`"${key}" cannot be set to null; this tool never clears or deletes data`);
      }
      if (containsOperator(value)) throw new AgentToolError(`value for "${key}" cannot contain $ keys`);
    }
    return values;
  }

  if (operations.includes('create')) {
    out.push(
      wrap(
        'create',
        `${prefix}_create`,
        `${about}Create a new ${modelName}. Fields you can set: ${writable.map((p) => describePath(model, p)).join(', ')}.${scoped}`,
        { type: 'object', properties: { values: writableSchema() }, required: ['values'], additionalProperties: false },
        async (raw, ctx) => {
          const input = checkInput(raw, ['values'], `${prefix}_create`);
          const scope = await getScope(ctx);
          const values = checkWrite(input.values, scope);
          const equalities = scope ? Object.fromEntries(Object.entries(scope).filter(([k]) => !k.startsWith('$'))) : {};
          const created = await model.create({ ...values, ...equalities });
          const plain = typeof (created as any).toObject === 'function' ? (created as any).toObject() : created;
          return { result: project(plain), count: 1 };
        },
      ),
    );
  }

  if (operations.includes('update')) {
    out.push(
      wrap(
        'update',
        `${prefix}_update`,
        `${about}Change fields on one ${modelName} by _id. Fields you can change: ${writable.map((p) => describePath(model, p)).join(', ')}.${scoped}`,
        {
          type: 'object',
          properties: { id: idSchema, set: writableSchema() },
          required: ['id', 'set'],
          additionalProperties: false,
        },
        async (raw, ctx) => {
          const input = checkInput(raw, ['id', 'set'], `${prefix}_update`);
          if (typeof input.id !== 'string' && typeof input.id !== 'number') throw new AgentToolError('id is required');
          const scope = await getScope(ctx);
          const set = checkWrite(input.set, scope);
          for (const [key, value] of Object.entries(set)) {
            if (clearsData(value)) {
              throw new AgentToolError(`"${key}" cannot contain null, an empty list or an empty object; this tool never clears or deletes data`);
            }
          }
          const projection = buildProjection(undefined, rules);
          const doc = await model
            .findOneAndUpdate(withScope(scope, { _id: input.id }), { $set: set }, {
              new: true, runValidators: true, projection, maxTimeMS,
            })
            .lean()
            .exec();
          if (!doc) throw new AgentToolError(`no ${modelName} with id ${String(input.id)}`);
          return { result: project(doc), count: 1 };
        },
      ),
    );
  }

  return out;
}

/** True when a value is, or contains, null, an empty list or an empty object, which would wipe what is stored. */
function clearsData(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0 || value.some(clearsData);
  if (typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false; // Date, ObjectId and similar
  const values = Object.values(value);
  return values.length === 0 || values.some(clearsData);
}

function containsOperator(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsOperator);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    return Object.entries(value).some(([k, v]) => k.startsWith('$') || containsOperator(v));
  }
  return false;
}

