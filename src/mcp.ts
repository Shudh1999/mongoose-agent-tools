import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { AgentToolset } from './types.js';

export interface McpOptions<Ctx> {
  /**
   * Builds the caller's context for each request. `extra` is the MCP request info,
   * including `authInfo` when your transport authenticates users.
   */
  context: (extra: any) => Ctx | Promise<Ctx>;
}

/** Adds `tools/list` and `tools/call` handlers for the toolset to an MCP `Server`. */
export function registerMcpTools<Ctx>(server: Server, toolset: AgentToolset<Ctx>, options: McpOptions<Ctx>): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolset.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as any,
      annotations: {
        readOnlyHint: t.readOnly,
        destructiveHint: false,
        idempotentHint: t.readOnly,
        openWorldHint: false,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const tool = toolset.get(request.params.name);
    if (!tool) {
      return { content: [{ type: 'text', text: `unknown tool "${request.params.name}"` }], isError: true };
    }
    try {
      const context = await options.context(extra);
      const result = await tool.execute(request.params.arguments ?? {}, context);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result as any };
    } catch (error) {
      return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  });
}

/**
 * Creates an MCP server that serves the toolset. Connect it to any transport:
 *
 * ```ts
 * const server = createMcpServer(toolset, { name: 'shop-data', version: '1.0.0', context: () => ({ shopId }) });
 * await server.connect(new StdioServerTransport());
 * ```
 */
export function createMcpServer<Ctx>(
  toolset: AgentToolset<Ctx>,
  options: McpOptions<Ctx> & { name: string; version: string; instructions?: string },
): Server {
  const server = new Server(
    { name: options.name, version: options.version },
    { capabilities: { tools: {} }, ...(options.instructions ? { instructions: options.instructions } : {}) },
  );
  registerMcpTools(server, toolset, options);
  return server;
}
