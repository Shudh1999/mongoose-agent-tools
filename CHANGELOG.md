# Changelog

## 0.1.0

- First release: `find`, `get`, `count` and `aggregate` tools for Mongoose models, read-only by default.
- Tenant scope enforced in code, failing closed when the context has no tenant.
- Hidden fields, including `select: false` paths and fields inside subdocument arrays.
- Opt-in `create` and `update` limited to `writable` fields. No delete or drop path exists, and updates refuse `null`, empty lists and empty objects.
- Adapters for MCP, the Anthropic and OpenAI APIs and the Vercel AI SDK.
- `toJsonSchema()` for turning a Mongoose schema into JSON Schema.
