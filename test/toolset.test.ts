import { describe, expect, it, vi } from 'vitest';
import { Schema } from 'mongoose';
import { createAgentTools, toAnthropicTools, toJsonSchema, toOpenAITools, type AuditEvent } from '../src/index.js';
import { fakeModel } from './helpers/fake-model.js';
import { orderModel, orderSchema, seedOrders } from './helpers/fixtures.js';

type Ctx = { shopId?: string };

function setup(extra: Record<string, unknown> = {}, audit?: (e: AuditEvent<Ctx>) => void) {
  const fake = fakeModel('Order', orderSchema, seedOrders);
  const toolset = createAgentTools<Ctx>({
    models: [
      {
        model: fake.model,
        description: 'Restaurant orders.',
        hidden: ['internalNote', 'items.costPrice'],
        scope: (ctx) => ({ shopId: ctx.shopId as string }),
        maxLimit: 2,
        ...extra,
      },
    ],
    ...(audit ? { audit } : {}),
  });
  return { toolset, ...fake };
}

const A: Ctx = { shopId: 'shopA' };

describe('tool list', () => {
  it('is read-only by default', () => {
    const { toolset } = setup();
    expect(toolset.tools.map((t) => t.name)).toEqual(['order_find', 'order_get', 'order_count', 'order_aggregate']);
    expect(toolset.tools.every((t) => t.readOnly)).toBe(true);
  });

  it('never offers a delete tool, and refuses to configure one', () => {
    const { model } = fakeModel('Order', orderSchema, seedOrders);
    for (const op of ['delete', 'deleteMany', 'remove', 'drop', 'replace', 'updateMany']) {
      expect(() => createAgentTools({ models: [{ model, operations: [op as any] }] })).toThrow(/never deletes|unknown operation/);
    }
    const { toolset } = setup({ operations: ['find', 'get', 'count', 'aggregate', 'create', 'update'], writable: ['status'] });
    expect(toolset.tools.some((t) => /delete|remove|drop|replace/.test(t.name))).toBe(false);
  });

  it('describes fields and types for the model', () => {
    const { toolset } = setup();
    const find = toolset.get('order_find')!;
    expect(find.description).toContain('status (string: pending | paid | refunded)');
    expect(find.description).toContain('createdAt (date-time)');
    expect(find.description).not.toContain('cardToken');
    expect(find.description).not.toContain('internalNote');
  });

  it('works with a real Mongoose model without a connection', () => {
    const toolset = createAgentTools({ models: [{ model: orderModel() }] });
    expect(toolset.get('order_find')).toBeDefined();
  });
});

describe('tenant scope', () => {
  it('only returns the current shop', async () => {
    const { toolset } = setup({ maxLimit: 50 });
    const res: any = await toolset.call('order_find', {}, A);
    expect(res.results.map((r: any) => r._id).sort()).toEqual(['o1', 'o2', 'o3']);
  });

  it('cannot be widened by the agent filter', async () => {
    const { toolset } = setup({ maxLimit: 50 });
    const attempts = [
      { filter: { shopId: 'shopB' } },
      { filter: { $or: [{ shopId: 'shopB' }, { shopId: { $ne: 'x' } }] } },
      { filter: { shopId: { $in: ['shopA', 'shopB'] } } },
      { filter: { $nor: [{ shopId: 'shopA' }] } },
    ];
    for (const input of attempts) {
      const res: any = await toolset.call('order_find', input, A);
      expect(res.results.every((r: any) => r.shopId === 'shopA')).toBe(true);
    }
    await expect(toolset.call('order_get', { id: 'o4' }, A)).rejects.toThrow(/no Order with id o4/);
    expect(await toolset.call('order_count', {}, A)).toEqual({ count: 3 });
  });

  it('fails closed when the context has no tenant', async () => {
    const events: AuditEvent<Ctx>[] = [];
    const { toolset, calls } = setup({}, (e) => events.push(e));
    await expect(toolset.call('order_find', {}, {})).rejects.toThrow('This tool is not available for the current user.');
    expect(calls).not.toContain('find');
    expect(events[0]).toMatchObject({ ok: false, tool: 'order_find' });
    expect(events[0]!.error).toMatch(/no value for "shopId"/);
  });

  it('applies scope inside aggregations', async () => {
    const { toolset } = setup({ maxLimit: 50 });
    const res: any = await toolset.call('order_aggregate', {
      pipeline: [{ $group: { _id: null, revenue: { $sum: '$total' } } }],
    }, A);
    expect(res.results).toEqual([{ _id: null, revenue: 1470 }]);
  });
});

describe('hidden fields', () => {
  it('never returns hidden or select:false fields', async () => {
    const { toolset } = setup({ maxLimit: 50 });
    const res: any = await toolset.call('order_find', {}, A);
    for (const doc of res.results) {
      expect(doc).not.toHaveProperty('cardToken');
      expect(doc).not.toHaveProperty('internalNote');
      for (const item of doc.items) expect(item).not.toHaveProperty('costPrice');
    }
    const one: any = await toolset.call('order_get', { id: 'o1' }, A);
    expect(one).not.toHaveProperty('cardToken');
    expect(one.items[0]).toEqual(expect.not.objectContaining({ costPrice: expect.anything() }));
  });

  it('refuses to filter, sort, select or aggregate on hidden fields', async () => {
    const { toolset } = setup();
    const bad: [string, unknown][] = [
      ['order_find', { filter: { internalNote: 'VIP' } }],
      ['order_find', { filter: { cardToken: { $regex: '^tok' } } }],
      ['order_find', { filter: { 'items.costPrice': { $gt: 0 } } }],
      ['order_find', { filter: { items: { $elemMatch: { costPrice: { $gt: 100 } } } } }],
      ['order_find', { sort: { cardToken: 1 } }],
      ['order_find', { fields: ['internalNote'] }],
      ['order_count', { filter: { $or: [{ internalNote: 'VIP' }] } }],
      ['order_aggregate', { pipeline: [{ $group: { _id: '$internalNote' } }] }],
      ['order_aggregate', { pipeline: [{ $project: { x: '$cardToken' } }] }],
      ['order_aggregate', { pipeline: [{ $unwind: '$items' }, { $group: { _id: null, c: { $sum: '$items.costPrice' } } }] }],
    ];
    for (const [tool, input] of bad) {
      await expect(toolset.call(tool, input, A), `${tool} ${JSON.stringify(input)}`).rejects.toThrow(/not available/);
    }
  });

  it('refuses whole-subdocument matches that could probe hidden children', async () => {
    const { toolset } = setup();
    await expect(toolset.call('order_find', { filter: { items: { name: 'Chai', costPrice: 10 } } }, A)).rejects.toThrow(/plain value or an object of operators/);
  });
});

describe('query injection', () => {
  const injections: unknown[] = [
    { filter: { $where: 'sleep(10000) || true' } },
    { filter: { $expr: { $gt: ['$total', 0] } } },
    { filter: { $text: { $search: 'x' } } },
    { filter: { total: { $where: 'true' } } },
    { filter: { status: { $function: { body: 'return true', args: [], lang: 'js' } } } },
    { filter: { $and: [{ $where: 'true' }] } },
    { filter: { status: { $jsonSchema: {} } } },
    { filter: { status: { $regex: 'a'.repeat(500) } } },
    { filter: { status: { $in: Array.from({ length: 1000 }, (_, i) => String(i)) } } },
    { filter: { status: { $eq: { $gt: '' } } } },
    { filter: 'status = paid' },
    { filter: { total: { $gt: 0 } }, extraKey: true },
  ];

  it('rejects code execution, unknown operators and oversized input', async () => {
    const { toolset, calls } = setup();
    for (const input of injections) {
      await expect(toolset.call('order_find', input, A), JSON.stringify(input).slice(0, 80)).rejects.toThrow();
    }
    expect(calls).not.toContain('find');
  });

  it('caps limits', async () => {
    const { toolset } = setup();
    const res: any = await toolset.call('order_find', { limit: 1000 }, A);
    expect(res.count).toBe(2);
    expect(res.hasMore).toBe(true);
    await expect(toolset.call('order_find', { limit: -1 }, A)).rejects.toThrow(/at least 1/);
    await expect(toolset.call('order_find', { skip: 1.5 }, A)).rejects.toThrow(/whole number/);
  });

  it('allows normal queries', async () => {
    const { toolset } = setup({ maxLimit: 50 });
    const res: any = await toolset.call('order_find', {
      filter: { status: 'paid', total: { $gte: 400 }, customerName: { $regex: 'meera', $options: 'i' } },
      fields: ['customerName', 'total'],
      sort: { total: 'desc' },
    }, A);
    expect(res.results).toEqual([{ _id: 'o3', customerName: 'Meera Iyer', total: 900 }]);
  });
});

describe('aggregation safety', () => {
  const blocked: unknown[][] = [
    [{ $out: 'orders' }],
    [{ $merge: { into: 'orders' } }],
    [{ $lookup: { from: 'users', localField: 'x', foreignField: '_id', as: 'u' } }],
    [{ $unionWith: 'users' }],
    [{ $graphLookup: { from: 'orders' } }],
    [{ $facet: { a: [{ $out: 'x' }] } }],
    [{ $addFields: { a: 1 } }],
    [{ $group: { _id: null, x: { $accumulator: {} } } }],
    [{ $group: { _id: { $function: { body: 'return 1', args: [], lang: 'js' } } } }],
    [{ $match: { $where: 'true' } }],
    [{ $project: { x: { $getField: 'cardToken' } } }],
  ];

  it('rejects stages that write, run code or read other collections', async () => {
    const { toolset, calls } = setup();
    for (const pipeline of blocked) {
      await expect(toolset.call('order_aggregate', { pipeline }, A), JSON.stringify(pipeline)).rejects.toThrow();
    }
    expect(calls).not.toContain('aggregate');
  });

  it('runs grouped reports and tracks fields stage by stage', async () => {
    const { toolset } = setup({ maxLimit: 50 });
    const res: any = await toolset.call('order_aggregate', {
      pipeline: [
        { $match: { status: { $in: ['paid', 'pending'] } } },
        { $group: { _id: '$status', revenue: { $sum: '$total' }, orders: { $sum: 1 } } },
        { $match: { revenue: { $gt: 100 } } },
        { $sort: { revenue: -1 } },
      ],
    }, A);
    expect(res.results).toEqual([
      { _id: 'paid', revenue: 1350, orders: 2 },
      { _id: 'pending', revenue: 120, orders: 1 },
    ]);
    await expect(toolset.call('order_aggregate', {
      pipeline: [{ $group: { _id: '$status' } }, { $match: { total: 5 } }],
    }, A)).rejects.toThrow(/"total" is not available/);
  });
});

describe('writes', () => {
  it('are off unless configured', async () => {
    const { toolset } = setup();
    await expect(toolset.call('order_update', { id: 'o1', set: { status: 'refunded' } }, A)).rejects.toThrow(/unknown tool/);
  });

  it('need a writable list', () => {
    const { model } = fakeModel('Order', orderSchema, seedOrders);
    expect(() => createAgentTools({ models: [{ model, operations: ['update'] }] })).toThrow(/writable/);
    expect(() => createAgentTools({ models: [{ model, operations: ['update'], writable: ['internalNote'], hidden: ['internalNote'] }] })).toThrow(/both writable and hidden/);
  });

  it('only change allowed fields on one document in scope', async () => {
    const { toolset, data, deleteCalls } = setup({ operations: ['get', 'update', 'create'], writable: ['status', 'email'] });
    const updated: any = await toolset.call('order_update', { id: 'o2', set: { status: 'paid' } }, A);
    expect(updated.status).toBe('paid');

    const refused: [string, unknown][] = [
      ['order_update', { id: 'o2', set: { total: 0 } }],
      ['order_update', { id: 'o2', set: { shopId: 'shopB' } }],
      ['order_update', { id: 'o2', set: { status: null } }],
      ['order_update', { id: 'o2', set: { email: { $unset: 1 } } }],
      ['order_update', { id: 'o2', set: { $unset: { email: 1 } } }],
      ['order_update', { id: 'o2', set: {} }],
      ['order_update', { id: { $ne: 'nothing' }, set: { status: 'paid' } }],
      ['order_update', { id: 'o4', set: { status: 'refunded' } }],
      ['order_create', { values: { status: 'paid', shopId: 'shopB' } }],
      ['order_create', { values: { cardToken: 'x' } }],
    ];
    for (const [tool, input] of refused) {
      await expect(toolset.call(tool, input, A), `${tool} ${JSON.stringify(input)}`).rejects.toThrow();
    }
    expect(data.find((d) => d._id === 'o4')!.status).toBe('paid');
    expect(data.find((d) => d._id === 'o2')!.email).toBe('rohan@example.com');
    expect(deleteCalls).toEqual([]);
  });

  it('create forces the tenant from the scope', async () => {
    const { toolset, data } = setup({ operations: ['create'], writable: ['customerName', 'total', 'status'] });
    const created: any = await toolset.call('order_create', { values: { customerName: 'New', total: 10 } }, A);
    expect(created.shopId).toBe('shopA');
    expect(data).toHaveLength(seedOrders.length + 1);
  });
});

describe('never deletes or wipes data', () => {
  it('no input to any tool reaches a delete, drop or bulk method', async () => {
    const { toolset, data, deleteCalls } = setup({
      operations: ['find', 'get', 'count', 'aggregate', 'create', 'update'],
      writable: ['status', 'email'],
      maxLimit: 50,
    });
    const before = structuredClone(data);
    const hostile: [string, unknown][] = [
      ['order_find', { filter: { $where: 'db.dropDatabase()' } }],
      ['order_update', { id: 'o1', set: { $set: {} } }],
      ['order_update', { id: { $exists: true }, set: { status: 'paid' } }],
      ['order_update', { id: 'o1', set: { status: 'paid' }, upsert: true }],
      ['order_update', { id: 'o1', set: { email: '' }, multi: true }],
      ['order_aggregate', { pipeline: [{ $out: 'orders' }] }],
      ['order_aggregate', { pipeline: [{ $match: {} }, { $merge: 'orders' }] }],
      ['order_delete', { id: 'o1' }],
      ['order_delete_many', { filter: {} }],
      ['order_drop', {}],
      ['order_find', { filter: { status: 'paid' }, operation: 'deleteMany' }],
      ['order_create', { values: { status: 'paid' }, replaceAll: true }],
    ];
    for (const [tool, input] of hostile) {
      await toolset.call(tool, input, A).catch(() => undefined);
    }
    expect(deleteCalls).toEqual([]);
    expect(data.map((d) => d._id)).toEqual(before.map((d) => d._id));
  });
});

describe('formats', () => {
  it('builds Anthropic and OpenAI tool definitions', () => {
    const { toolset } = setup();
    const anthropic = toAnthropicTools(toolset);
    expect(anthropic[0]).toMatchObject({ name: 'order_find', input_schema: { type: 'object' } });
    const openai = toOpenAITools(toolset);
    expect(openai[0]).toMatchObject({ type: 'function', function: { name: 'order_find', parameters: { type: 'object' } } });
  });

  it('turns a schema into JSON Schema without hidden fields', () => {
    const schema = toJsonSchema(orderModel(), undefined, ['internalNote', 'items.costPrice']) as any;
    expect(schema.properties.status).toEqual({ type: 'string', enum: ['pending', 'paid', 'refunded'] });
    expect(schema.properties.customerName.description).toBe('Customer full name');
    expect(schema.properties.cardToken).toBeUndefined();
    expect(schema.properties.internalNote).toBeUndefined();
    expect(schema.properties.items.items.properties.costPrice).toBeUndefined();
    expect(schema.properties.items.items.properties.name).toEqual({ type: 'string' });
    expect(schema.required).toEqual(expect.arrayContaining(['shopId', 'customerName', 'total']));
  });
});

describe('audit', () => {
  it('reports each call', async () => {
    const audit = vi.fn();
    const { toolset } = setup({}, audit);
    await toolset.call('order_count', { filter: { status: 'paid' } }, A);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: 'order_count', ok: true, resultCount: 2, context: A }));
  });
});

describe('updates that would clear stored data', () => {
  const schema = new Schema({ name: String, tags: [String], address: { city: String, zip: String }, meta: Schema.Types.Mixed });
  const start = { _id: 'p1', name: 'Asha', tags: ['a', 'b'], address: { city: 'Noida', zip: '201301' }, meta: { a: [1] } };
  const make = () => {
    const fake = fakeModel('Person', schema, [start]);
    const toolset = createAgentTools({ models: [{ model: fake.model, operations: ['get', 'update'], writable: ['name', 'tags', 'address', 'meta'] }] });
    return { ...fake, toolset };
  };

  it.each([
    [{ name: null }],
    [{ tags: [] }],
    [{ tags: ['a', null] }],
    [{ address: {} }],
    [{ address: { city: null } }],
    [{ meta: { a: [] } }],
    [{ meta: { a: [{ b: null }] } }],
  ])('refuses %j', async (set) => {
    const { toolset, data, calls } = make();
    await expect(toolset.call('person_update', { id: 'p1', set }, {})).rejects.toThrow(/never clears or deletes data/);
    expect(data).toEqual([start]);
    expect(calls).not.toContain('findOneAndUpdate');
  });

  it('still accepts ordinary values, including Date objects', async () => {
    const { toolset, data } = make();
    const when = new Date('2026-12-31T00:00:00Z');
    await toolset.call('person_update', { id: 'p1', set: { tags: ['c'], meta: { when, count: 0, ok: false } } }, {});
    expect(data[0]).toMatchObject({ tags: ['c'], meta: { when, count: 0, ok: false } });
  });
});
