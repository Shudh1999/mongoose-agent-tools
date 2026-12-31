# mongoose-agent-tools

**Let AI agents query your MongoDB data through your Mongoose models, safely.**

[![CI](https://github.com/Shudh1999/mongoose-agent-tools/actions/workflows/ci.yml/badge.svg)](https://github.com/Shudh1999/mongoose-agent-tools/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/mongoose-agent-tools.svg)](https://www.npmjs.com/package/mongoose-agent-tools)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`mongoose-agent-tools` turns your Mongoose models into tools that Claude, ChatGPT, Gemini or any agent can call, through **MCP**, the **Anthropic** and **OpenAI** APIs, or the **Vercel AI SDK**. Your rules are enforced in code on every call, never left to the prompt:

- **Read-only by default.** Writes are opt-in, field by field.
- **It never deletes.** There is no delete, drop, replace or bulk-write code path, and no option to add one.
- **Tenant scope in code.** Every query is limited to the signed-in user's data, and a missing tenant id fails the call instead of returning everyone's data.
- **Hidden fields stay hidden.** Password hashes, card tokens and `select: false` fields can't be read, filtered, sorted or probed with `$regex`, even inside subdocument arrays.
- **No code execution.** `$where`, `$expr`, `$function`, `$lookup`, `$out`, `$merge` and every other operator outside a small allowlist are refused.
- **Capped results and time.** Every call has a row limit and a server-side `maxTimeMS`.

Zero runtime dependencies. TypeScript types included. Works with Mongoose 8 and 9 on Node 22+.

## Why

Giving an agent your database is easy. Giving it *only what the current user may see* is the hard part. Raw database MCP servers connect with a database user and see whole collections; your app's rules (which shop a user belongs to, which fields are private) live in your code, not in MongoDB. Putting "only show shop 42" in a prompt is not access control.

This package puts those rules next to your models, where they already make sense.

## Install

```bash
npm install mongoose-agent-tools
# for MCP servers, also:
npm install @modelcontextprotocol/sdk
```

## Quick start

```ts
import { createAgentTools } from 'mongoose-agent-tools';
import { Order } from './models/order.js';

const toolset = createAgentTools({
  models: [
    {
      model: Order,
      description: 'Restaurant orders.',
      hidden: ['internalNote', 'customer.phone', 'items.costPrice'], // never readable
      scope: (ctx) => ({ shopId: ctx.shopId }),                    // always applied
      maxLimit: 50,
    },
  ],
});

// The agent gets: order_find, order_get, order_count, order_aggregate
const result = await toolset.call(
  'order_aggregate',
  { pipeline: [{ $group: { _id: '$status', revenue: { $sum: '$total' } } }] },
  { shopId: req.user.shopId },
);
```

Every tool comes with a JSON Schema and a description that lists the readable fields and their types, so the model knows what it can ask for.

## Use it with your AI stack

### MCP (Claude Desktop, Claude Code, Cursor, any MCP client)

```ts
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from 'mongoose-agent-tools/mcp';

const server = createMcpServer(toolset, {
  name: 'shop-orders',
  version: '1.0.0',
  context: (extra) => ({ shopId: process.env.SHOP_ID }), // or read extra.authInfo on HTTP transports
});
await server.connect(new StdioServerTransport());
```

Read tools are marked `readOnlyHint: true` and none are destructive. A complete server is in [`examples/mcp-server.mjs`](examples/mcp-server.mjs).

### Anthropic (Claude) API

```ts
import Anthropic from '@anthropic-ai/sdk';
import { runAnthropicToolCalls, toAnthropicTools } from 'mongoose-agent-tools';

const response = await anthropic.messages.create({ model, max_tokens: 1024, tools: toAnthropicTools(toolset), messages });
if (response.stop_reason === 'tool_use') {
  messages.push({ role: 'assistant', content: response.content });
  messages.push({ role: 'user', content: await runAnthropicToolCalls(toolset, response.content, ctx) });
}
```

See [`examples/claude-agent.mjs`](examples/claude-agent.mjs) for the full loop.

### OpenAI

```ts
import { toOpenAITools, toOpenAIResponsesTools } from 'mongoose-agent-tools';

const tools = toOpenAITools(toolset);          // Chat Completions
const responsesTools = toOpenAIResponsesTools(toolset); // Responses API
// run a call: await toolset.call(name, JSON.parse(args), ctx)
```

### Vercel AI SDK

```ts
import { generateText, jsonSchema, stepCountIs } from 'ai';
import { toAiSdkTools } from 'mongoose-agent-tools';

const { text } = await generateText({
  model,
  prompt: 'Which dishes sold best this week?',
  tools: toAiSdkTools(toolset, { jsonSchema, context: { shopId } }),
  stopWhen: stepCountIs(5),
});
```

## Tools

For a model named `Order`, the tool names start with `order_` (set `name` to change the prefix).

| Tool | What it does |
| --- | --- |
| `order_find` | `filter`, `fields`, `sort`, `limit`, `skip`. Returns `{ results, count, skip, hasMore }`. |
| `order_get` | One document by `id`. |
| `order_count` | Count documents matching a `filter`. |
| `order_aggregate` | Read-only pipeline with `$match $group $sort $limit $skip $count $project $unwind $sortByCount`. |
| `order_create` | Opt-in. Creates one document from `writable` fields; scope values are forced. |
| `order_update` | Opt-in. `$set` on `writable` fields of one document by `id`, inside the scope, with validators. |

Filters accept plain values and `$eq $ne $gt $gte $lt $lte $in $nin $all $exists $regex $options $not $elemMatch $size $type`, combined with `$and $or $nor`. Dates can be ISO strings; Mongoose casts them.

## Configuration

```ts
createAgentTools({
  models: [{
    model: Order,               // required
    name: 'order',              // tool name prefix, default: model name in snake_case
    description: '...',         // shown to the model
    fields: ['status', 'total'],// readable paths, default: all except hidden, select:false and __v
    hidden: ['cardToken'],      // never readable, filterable, sortable or writable
    scope: (ctx) => ({ shopId: ctx.shopId }),
    operations: ['find', 'get', 'count', 'aggregate'], // add 'create' / 'update' to allow writes
    writable: ['status'],       // required for create/update
    maxLimit: 50,               // default 50
    defaultLimit: 20,           // default 20
    maxTimeMS: 5000,            // default 5000
  }],
  audit: (event) => logger.info(event), // every call: tool, input, context, ok, error, durationMs
  maxRegexLength: 100,
  maxListLength: 100,
  maxPipelineStages: 10,
});
```

Errors thrown by tools are `AgentToolError`s with a message written for the model, such as `field "cardToken" is not available` or `operator $where is not allowed`, so it can correct its next call. Problems in your own config (for example a scope with no tenant id) reach the model only as "This tool is not available for the current user."; the real reason goes to your `audit` hook.

### JSON Schema from Mongoose

```ts
import { toJsonSchema } from 'mongoose-agent-tools';

const schema = toJsonSchema(Order, ['customerName', 'total', 'items'], ['items.costPrice']);
// use it for structured output, form generation or docs
```

Add `description` to any schema path and it shows up in the JSON Schema and the tool descriptions.

## Safety model

| Threat | What stops it |
| --- | --- |
| Agent asks for another tenant's data | Scope is combined with `$and` outside the agent's filter, and also applied first in every pipeline |
| Scope function returns `undefined` (bug, missing session) | Call fails; nothing runs |
| Reading private fields | Inclusion projection, a second strip of hidden paths in code, and refusal to filter, sort or group on them |
| `$where`, `$function`, `$accumulator`, `$expr` | Operator allowlist |
| `$lookup`, `$unionWith`, `$graphLookup` into other collections | Stage allowlist |
| `$out`, `$merge`, deletes, drops, `updateMany`, upserts | No code path exists; refused before reaching MongoDB |
| Clearing data with `null`, `[]`, `{}` or `$unset` | Updates refuse `null`, empty lists and empty objects at any depth, and any `$` key |
| Huge results or slow regexes | `maxLimit`, `maxTimeMS`, regex length and list size limits |

These rules are covered by tests, including a MongoDB integration suite that sends hostile tool inputs and checks the collection is unchanged afterwards. Found a way around them? Please report it privately: see [SECURITY.md](SECURITY.md).

`order_update` can still overwrite the fields you list in `writable` with new values, such as a shorter list. Keep that list small, and leave out any field a TTL index uses, because MongoDB itself deletes documents when that date passes.

Use a database user with only the permissions your app needs as well. This package is a strong layer, not a reason to skip the others.

## Examples

```bash
git clone https://github.com/Shudh1999/mongoose-agent-tools.git && cd mongoose-agent-tools
npm install && npm run build
MONGODB_URI=mongodb://127.0.0.1:27017/demo node examples/quickstart.mjs
```

- [`examples/quickstart.mjs`](examples/quickstart.mjs): the tools, plus the attacks they refuse
- [`examples/mcp-server.mjs`](examples/mcp-server.mjs): a stdio MCP server for Claude Desktop or Claude Code
- [`examples/claude-agent.mjs`](examples/claude-agent.mjs): a Claude agent loop with the Anthropic SDK

## Roadmap

- `distinct` tool and per-field enum hints from real data
- Express and NestJS helpers that build the context from the request
- Field-level masking (show the last 4 digits of a phone number)

Ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT © Shudhanshu Dwivedi
