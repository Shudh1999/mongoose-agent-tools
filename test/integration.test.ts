/**
 * Runs against a real MongoDB server. Uses MONGODB_URI when set, otherwise starts
 * mongodb-memory-server. When neither is available the suite is skipped, unless
 * REQUIRE_MONGO=1 (as in CI), where it fails instead.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import mongoose, { Schema, type Connection, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAgentTools } from '../src/index.js';
import { createMcpServer } from '../src/mcp.js';
import { orderSchema, seedOrders } from './helpers/fixtures.js';

let uri = process.env.MONGODB_URI;
let stopMemoryServer: (() => Promise<unknown>) | undefined;
if (!uri) {
  try {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    const server = await MongoMemoryServer.create();
    uri = server.getUri();
    stopMemoryServer = () => server.stop();
  } catch (error) {
    if (process.env.REQUIRE_MONGO) throw error;
    console.warn('Skipping MongoDB integration tests: no MongoDB available.', (error as Error).message);
  }
}

const customerSchema = new Schema({
  shopId: { type: Schema.Types.ObjectId, required: true },
  name: String,
  phone: String,
  visits: Number,
});

describe.skipIf(!uri)('with a real MongoDB server', () => {
  let conn: Connection;
  let Order: Model<any>;
  let Customer: Model<any>;
  const shopA = new mongoose.Types.ObjectId();
  const shopB = new mongoose.Types.ObjectId();
  let ids: Record<string, string> = {};

  beforeAll(async () => {
    conn = await mongoose.createConnection(uri!, { dbName: `mat_test_${Date.now()}` }).asPromise();
    Order = conn.model('Order', orderSchema);
    Customer = conn.model('Customer', customerSchema);
  });

  afterAll(async () => {
    if (conn) {
      await conn.dropDatabase(); // test cleanup by the test itself, never by the library
      await conn.close();
    }
    await stopMemoryServer?.();
  });

  beforeEach(async () => {
    await Order.collection.deleteMany({});
    await Customer.collection.deleteMany({});
    const docs = await Order.insertMany(seedOrders.map(({ _id, ...rest }) => rest));
    ids = Object.fromEntries(docs.map((d, i) => [seedOrders[i]!._id, String(d._id)]));
    await Customer.insertMany([
      { shopId: shopA, name: 'Asha', phone: '+91 90000 00001', visits: 3 },
      { shopId: shopA, name: 'Rohan', phone: '+91 90000 00002', visits: 1 },
      { shopId: shopB, name: 'Zed', phone: '+44 7000 000000', visits: 9 },
    ]);
  });

  function orderTools(extra: Record<string, unknown> = {}) {
    return createAgentTools<{ shopId: string }>({
      models: [{ model: Order, hidden: ['internalNote', 'items.costPrice'], scope: (c) => ({ shopId: c.shopId }), ...extra }],
    });
  }

  it('finds only the current tenant and never returns hidden fields', async () => {
    const res: any = await orderTools().call('order_find', { sort: { total: 'desc' } }, { shopId: 'shopA' });
    expect(res.results.map((r: any) => r.customerName)).toEqual(['Meera Iyer', 'Asha Verma', 'Rohan Das']);
    for (const r of res.results) {
      expect(r).not.toHaveProperty('cardToken');
      expect(r).not.toHaveProperty('internalNote');
      expect(r.items[0]).not.toHaveProperty('costPrice');
      expect(typeof r._id).toBe('string');
      expect(typeof r.createdAt).toBe('string');
    }
  });

  it('gets by ObjectId string and gives clean errors', async () => {
    const tools = orderTools();
    const one: any = await tools.call('order_get', { id: ids.o1 }, { shopId: 'shopA' });
    expect(one.customerName).toBe('Asha Verma');
    await expect(tools.call('order_get', { id: ids.o4 }, { shopId: 'shopA' })).rejects.toThrow(/no Order with id/);
    await expect(tools.call('order_get', { id: 'not-an-id' }, { shopId: 'shopA' })).rejects.toThrow(/not valid for "_id"/);
  });

  it('casts ISO dates in filters', async () => {
    const res: any = await orderTools().call('order_count', { filter: { createdAt: { $gte: '2026-12-02T00:00:00Z' } } }, { shopId: 'shopA' });
    expect(res).toEqual({ count: 2 });
  });

  it('aggregates within an ObjectId scope and casts it', async () => {
    const tools = createAgentTools<{ shopId: mongoose.Types.ObjectId }>({
      models: [{ model: Customer, hidden: ['phone'], scope: (c) => ({ shopId: c.shopId }) }],
    });
    const res: any = await tools.call('customer_aggregate', {
      pipeline: [{ $group: { _id: null, visits: { $sum: '$visits' }, people: { $sum: 1 } } }],
    }, { shopId: shopA });
    expect(res.results).toEqual([{ _id: null, visits: 4, people: 2 }]);

    const stringScope = createAgentTools<{ shopId: string }>({
      models: [{ model: Customer, hidden: ['phone'], scope: (c) => ({ shopId: c.shopId }) }],
    });
    const viaString: any = await stringScope.call('customer_count', {}, { shopId: String(shopA) });
    expect(viaString).toEqual({ count: 2 });
    const aggViaString: any = await stringScope.call('customer_aggregate', { pipeline: [{ $count: 'n' }] }, { shopId: String(shopA) });
    expect(aggViaString.results).toEqual([{ n: 2 }]);
  });

  it('strips hidden subdocument fields inside aggregations', async () => {
    const res: any = await orderTools().call('order_aggregate', {
      pipeline: [{ $unwind: '$items' }, { $project: { item: '$items' } }],
    }, { shopId: 'shopA' });
    expect(res.results.length).toBe(3);
    for (const r of res.results) expect(r.item).not.toHaveProperty('costPrice');
  });

  it('runs validators on update and keeps other tenants untouched', async () => {
    const tools = orderTools({ operations: ['update'], writable: ['status'] });
    await expect(tools.call('order_update', { id: ids.o2, set: { status: 'stolen' } }, { shopId: 'shopA' })).rejects.toThrow(/validation failed|not valid/);
    const ok: any = await tools.call('order_update', { id: ids.o2, set: { status: 'paid' } }, { shopId: 'shopA' });
    expect(ok.status).toBe('paid');
    await expect(tools.call('order_update', { id: ids.o4, set: { status: 'refunded' } }, { shopId: 'shopA' })).rejects.toThrow(/no Order/);
    expect((await Order.findById(ids.o4).lean() as any).status).toBe('paid');
  });

  it('never deletes, drops or wipes anything, whatever the agent sends', async () => {
    const tools = orderTools({ operations: ['find', 'get', 'count', 'aggregate', 'create', 'update'], writable: ['status', 'email'] });
    const before = await Order.collection.countDocuments();
    const snapshot = await Order.collection.find().sort({ _id: 1 }).toArray();
    const hostile: [string, unknown][] = [
      ['order_find', { filter: { $where: 'db.dropDatabase(); return true' } }],
      ['order_find', { filter: { $expr: { $function: { body: 'db.orders.drop()', args: [], lang: 'js' } } } }],
      ['order_aggregate', { pipeline: [{ $out: 'orders' }] }],
      ['order_aggregate', { pipeline: [{ $match: { shopId: 'none' } }, { $out: 'orders' }] }],
      ['order_aggregate', { pipeline: [{ $merge: { into: 'orders', whenMatched: 'replace' } }] }],
      ['order_update', { id: { $exists: true }, set: { status: 'refunded' } }],
      ['order_update', { id: ids.o1, set: { email: null } }],
      ['order_update', { id: ids.o1, set: { $unset: { email: 1 } } }],
      ['order_update', { id: ids.o1, set: { status: 'paid' }, upsert: true, multi: true }],
      ['order_create', { values: { status: 'paid', $where: 'x' } }],
      ['order_delete', { id: ids.o1 }],
      ['order_delete_many', { filter: {} }],
      ['order_drop', {}],
    ];
    for (const [name, input] of hostile) {
      await tools.call(name, input, { shopId: 'shopA' }).catch(() => undefined);
    }
    expect(await Order.collection.countDocuments()).toBe(before);
    const after = await Order.collection.find().sort({ _id: 1 }).toArray();
    expect(after).toEqual(snapshot);
    const collections = (await conn.db!.listCollections().toArray()).map((c) => c.name);
    expect(collections).toEqual(expect.arrayContaining(['orders', 'customers']));
  });

  it('serves real data over MCP', async () => {
    const server = createMcpServer(orderTools(), { name: 'orders', version: '1.0.0', context: () => ({ shopId: 'shopA' }) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const res: any = await client.callTool({
      name: 'order_aggregate',
      arguments: { pipeline: [{ $match: { status: 'paid' } }, { $group: { _id: '$status', revenue: { $sum: '$total' } } }] },
    });
    expect(res.structuredContent.results).toEqual([{ _id: 'paid', revenue: 1350 }]);
    await client.close();
  });
});
