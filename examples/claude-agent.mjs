// A tiny Claude agent that answers questions about one shop's orders.
//
//   npm i @anthropic-ai/sdk
//   ANTHROPIC_API_KEY=... MONGODB_URI=... node examples/claude-agent.mjs "How much did we take today?"
import Anthropic from '@anthropic-ai/sdk';
import mongoose from 'mongoose';
import { createAgentTools, runAnthropicToolCalls, toAnthropicTools } from 'mongoose-agent-tools';
import { Order, seed } from './shop-model.mjs';

await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/agent-tools-demo');
await seed();

const toolset = createAgentTools({
  models: [{ model: Order, hidden: ['internalNote', 'phone', 'items.costPrice'], scope: (ctx) => ({ shopId: ctx.shopId }) }],
});
const ctx = { shopId: 'shop-1' }; // in a real app, take this from the signed-in user

const client = new Anthropic();
const model = process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-5-6';
const messages = [{ role: 'user', content: process.argv[2] ?? 'Who are my top customers by total spend?' }];

for (let turn = 0; turn < 6; turn++) {
  const response = await client.messages.create({ model, max_tokens: 1024, tools: toAnthropicTools(toolset), messages });
  messages.push({ role: 'assistant', content: response.content });
  if (response.stop_reason !== 'tool_use') {
    console.log(response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
    break;
  }
  messages.push({ role: 'user', content: await runAnthropicToolCalls(toolset, response.content, ctx) });
}
await mongoose.disconnect();
