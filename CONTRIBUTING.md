# Contributing

Thanks for helping. Issues, ideas and pull requests are all welcome.

## Setup

```bash
git clone https://github.com/Shudh1999/mongoose-agent-tools.git
cd mongoose-agent-tools
npm install
npm test            # unit tests run without MongoDB
```

To run the MongoDB tests too, point them at a server:

```bash
docker run -d -p 27017:27017 mongo:7
MONGODB_URI=mongodb://127.0.0.1:27017 npm run build && MONGODB_URI=mongodb://127.0.0.1:27017 npm test
```

Without `MONGODB_URI`, the suite tries `mongodb-memory-server`, and skips the database tests if it cannot start one.

## Ground rules for changes

- **Never add a way to delete data.** No delete, drop, replace or bulk operations, and no option to turn them on.
- **Allowlist, don't denylist.** New query operators or pipeline stages need a test showing they cannot reach hidden fields, other tenants or other collections.
- **Fail closed.** If a check is unsure, refuse the call with a clear message the model can act on.
- Keep runtime dependencies at zero. `mongoose` and `@modelcontextprotocol/sdk` are peer dependencies.

## Project layout

- `src/sanitize.ts`: filter, sort and projection checks
- `src/pipeline.ts`: aggregation checks
- `src/fields.ts`: readable and hidden fields, JSON Schema
- `src/toolset.ts`: the tools
- `src/formats.ts`, `src/mcp.ts`: adapters for Claude, OpenAI, the AI SDK and MCP
