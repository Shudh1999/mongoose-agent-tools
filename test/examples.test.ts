/**
 * Starts examples/mcp-server.mjs as a real stdio MCP server and talks to it with the MCP client.
 * Needs MONGODB_URI and a build (npm run build); skipped otherwise.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const uri = process.env.MONGODB_URI;
const built = existsSync(`${root}dist/index.js`);

describe.skipIf(!uri || !built)('examples/mcp-server.mjs over stdio', () => {
  it('serves one shop and refuses everything else', async () => {
    const dbUri = uri!.replace(/\/?(\?|$)/, `/mat_example_${Date.now()}$1`);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [`${root}examples/mcp-server.mjs`],
      cwd: root,
      env: { ...process.env, MONGODB_URI: dbUri, SHOP_ID: 'shop-1', SEED_DEMO_DATA: '1' } as Record<string, string>,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'example-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['order_find', 'order_get', 'order_count', 'order_aggregate']);

      const found: any = await client.callTool({ name: 'order_find', arguments: { sort: { total: 'desc' } } });
      const names = found.structuredContent.results.map((r: any) => r.customerName);
      expect(names).toEqual(['Meera Iyer', 'Asha Verma', 'Rohan Das']);
      for (const r of found.structuredContent.results) {
        expect(r).not.toHaveProperty('phone');
        expect(r).not.toHaveProperty('cardToken');
      }

      const refused: any = await client.callTool({ name: 'order_aggregate', arguments: { pipeline: [{ $out: 'orders' }] } });
      expect(refused.isError).toBe(true);

      const count: any = await client.callTool({ name: 'order_count', arguments: {} });
      expect(count.structuredContent).toEqual({ count: 3 });
    } finally {
      await client.close();
    }
  });
});
