import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { generateText, jsonSchema, stepCountIs } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { createAgentTools, runAnthropicToolCalls, toAiSdkTools } from '../src/index.js';
import { createMcpServer } from '../src/mcp.js';
import { fakeModel } from './helpers/fake-model.js';
import { orderSchema, seedOrders } from './helpers/fixtures.js';

function makeToolset() {
  const fake = fakeModel('Order', orderSchema, seedOrders);
  const toolset = createAgentTools<{ shopId: string }>({
    models: [{ model: fake.model, hidden: ['internalNote'], scope: (ctx) => ({ shopId: ctx.shopId }) }],
  });
  return { toolset, ...fake };
}

describe('MCP server', () => {
  it('lists and calls tools over a real MCP client connection', async () => {
    const { toolset } = makeToolset();
    const server = createMcpServer(toolset, { name: 'orders', version: '1.0.0', context: () => ({ shopId: 'shopA' }) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['order_find', 'order_get', 'order_count', 'order_aggregate']);
    expect(tools[0]!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });

    const ok: any = await client.callTool({ name: 'order_count', arguments: { filter: { status: 'paid' } } });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(ok.content[0].text)).toEqual({ count: 2 });
    expect(ok.structuredContent).toEqual({ count: 2 });

    const bad: any = await client.callTool({ name: 'order_find', arguments: { filter: { $where: 'true' } } });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/not allowed/);

    const unknown: any = await client.callTool({ name: 'order_delete', arguments: { id: 'o1' } });
    expect(unknown.isError).toBe(true);

    await client.close();
  });
});

describe('AI SDK', () => {
  it('runs a tool call made by the model and feeds back the result', async () => {
    const { toolset } = makeToolset();
    let step = 0;
    let seenToolResult = '';
    const model = new MockLanguageModelV3({
      doGenerate: async (options: any) => {
        step++;
        if (step === 1) {
          return {
            content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'order_aggregate', input: JSON.stringify({
              pipeline: [{ $group: { _id: null, revenue: { $sum: '$total' } } }],
            }) }],
            finishReason: { unified: 'tool-calls', raw: 'tool_use' },
            usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            warnings: [],
          } as any;
        }
        const toolMessage = options.prompt.find((m: any) => m.role === 'tool');
        seenToolResult = JSON.stringify(toolMessage?.content?.[0]?.output);
        return {
          content: [{ type: 'text', text: 'Revenue is 1470.' }],
          finishReason: { unified: 'stop', raw: 'end_turn' },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          warnings: [],
        } as any;
      },
    });

    const result = await generateText({
      model,
      prompt: 'What is my revenue?',
      tools: toAiSdkTools(toolset, { jsonSchema, context: { shopId: 'shopA' } }) as any,
      stopWhen: stepCountIs(3),
    });
    expect(result.text).toBe('Revenue is 1470.');
    expect(seenToolResult).toContain('1470');
    expect(seenToolResult).not.toContain('5000');
  });
});

describe('Anthropic helper', () => {
  it('turns tool_use blocks into tool_result blocks', async () => {
    const { toolset } = makeToolset();
    const results = await runAnthropicToolCalls(toolset, [
      { type: 'text' },
      { type: 'tool_use', id: 'tu1', name: 'order_count', input: {} },
      { type: 'tool_use', id: 'tu2', name: 'order_find', input: { filter: { internalNote: 'VIP' } } },
    ], { shopId: 'shopA' });
    expect(results).toEqual([
      { type: 'tool_result', tool_use_id: 'tu1', content: '{"count":3}' },
      { type: 'tool_result', tool_use_id: 'tu2', content: 'field "internalNote" is not available', is_error: true },
    ]);
  });
});
