// An MCP server over stdio that lets Claude Desktop, Claude Code, Cursor or any MCP client
// read one shop's orders safely.
//
//   npm run build
//   MONGODB_URI="mongodb://localhost:27017/agent-tools-demo" SHOP_ID=shop-1 node examples/mcp-server.mjs
//
// Claude Code:  claude mcp add shop-orders -e MONGODB_URI=... -e SHOP_ID=shop-1 -- node /path/to/examples/mcp-server.mjs
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import mongoose from 'mongoose';
import { createAgentTools } from 'mongoose-agent-tools';
import { createMcpServer } from 'mongoose-agent-tools/mcp';
import { Order, seed } from './shop-model.mjs';

const shopId = process.env.SHOP_ID;
if (!shopId) {
  console.error('Set SHOP_ID to the shop this server may read.');
  process.exit(1);
}

await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/agent-tools-demo');
if (process.env.SEED_DEMO_DATA) await seed();

const toolset = createAgentTools({
  models: [
    {
      model: Order,
      description: 'Restaurant orders for this shop.',
      hidden: ['internalNote', 'phone', 'items.costPrice'],
      scope: () => ({ shopId }),
    },
  ],
  // stdout is the MCP channel, so log to stderr.
  audit: (e) => console.error(`[audit] ${e.tool} ok=${e.ok} ${e.durationMs}ms`),
});

const server = createMcpServer(toolset, {
  name: 'shop-orders',
  version: '1.0.0',
  instructions: 'Read-only access to this shop\'s orders. Use order_aggregate for totals.',
  context: () => ({ shopId }),
});
await server.connect(new StdioServerTransport());
console.error(`shop-orders MCP server ready for ${shopId}`);
