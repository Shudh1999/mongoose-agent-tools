// Try the toolset in a minute:
//   npm run build && MONGODB_URI="mongodb://localhost:27017/agent-tools-demo" node examples/quickstart.mjs
import mongoose from 'mongoose';
import { createAgentTools } from 'mongoose-agent-tools';
import { Order, seed } from './shop-model.mjs';

const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/agent-tools-demo';
await mongoose.connect(uri);
await seed();

const toolset = createAgentTools({
  models: [
    {
      model: Order,
      description: 'Restaurant orders.',
      hidden: ['internalNote', 'phone', 'items.costPrice'], // cardToken is select:false, so it is hidden already
      scope: (ctx) => ({ shopId: ctx.shopId }), // every query is limited to the signed-in shop
      maxLimit: 25,
    },
  ],
  audit: (e) => console.log(`  audit: ${e.tool} ok=${e.ok} ${e.durationMs}ms${e.error ? ` (${e.error})` : ''}`),
});

const ctx = { shopId: 'shop-1' };
console.log('Tools for the agent:', toolset.tools.map((t) => t.name).join(', '));

console.log('\nPaid orders, biggest first:');
console.log(await toolset.call('order_find', { filter: { status: 'paid' }, sort: { total: 'desc' }, fields: ['customerName', 'total'] }, ctx));

console.log('\nRevenue by status:');
console.log(await toolset.call('order_aggregate', { pipeline: [{ $group: { _id: '$status', revenue: { $sum: '$total' } } }, { $sort: { revenue: -1 } }] }, ctx));

console.log('\nThings an agent might try that are refused:');
for (const [tool, input] of [
  ['order_find', { filter: { shopId: 'shop-2' } }],
  ['order_find', { filter: { $where: 'db.dropDatabase()' } }],
  ['order_find', { filter: { internalNote: { $regex: '.' } } }],
  ['order_aggregate', { pipeline: [{ $out: 'orders' }] }],
  ['order_delete', { id: 'anything' }],
]) {
  try {
    const result = await toolset.call(tool, input, ctx);
    console.log(`  ${tool} ->`, JSON.stringify(result));
  } catch (error) {
    console.log(`  ${tool} refused: ${error.message}`);
  }
}

console.log('\nStill', await Order.countDocuments(), 'orders in the database.');
await mongoose.disconnect();
