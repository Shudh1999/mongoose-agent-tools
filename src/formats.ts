import type { AgentToolset, JsonSchema } from './types.js';

/** Tool definitions for the Anthropic Messages API (`tools` parameter). */
export function toAnthropicTools(toolset: AgentToolset<any>): { name: string; description: string; input_schema: JsonSchema }[] {
  return toolset.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
}

/** Tool definitions for the OpenAI Chat Completions API. */
export function toOpenAITools(
  toolset: AgentToolset<any>,
): { type: 'function'; function: { name: string; description: string; parameters: JsonSchema } }[] {
  return toolset.tools.map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
}

/** Tool definitions for the OpenAI Responses API. */
export function toOpenAIResponsesTools(
  toolset: AgentToolset<any>,
): { type: 'function'; name: string; description: string; parameters: JsonSchema }[] {
  return toolset.tools.map((t) => ({ type: 'function' as const, name: t.name, description: t.description, parameters: t.inputSchema }));
}

export interface AiSdkOptions<Ctx> {
  /** The `jsonSchema` helper from the `ai` package: `import { jsonSchema } from 'ai'`. */
  jsonSchema: (schema: any) => any;
  /** The caller's context (tenant, user) for this request. */
  context: Ctx | (() => Ctx | Promise<Ctx>);
}

/**
 * Tools for the Vercel AI SDK (`generateText({ tools })`).
 *
 * ```ts
 * import { generateText, jsonSchema } from 'ai';
 * const tools = toAiSdkTools(toolset, { jsonSchema, context: { shopId } });
 * ```
 */
export function toAiSdkTools<Ctx>(
  toolset: AgentToolset<Ctx>,
  options: AiSdkOptions<Ctx>,
): Record<string, { description: string; inputSchema: unknown; execute: (input: unknown) => Promise<unknown> }> {
  const resolve = async (): Promise<Ctx> =>
    typeof options.context === 'function' ? await (options.context as () => Ctx | Promise<Ctx>)() : options.context;
  const out: Record<string, { description: string; inputSchema: unknown; execute: (input: unknown) => Promise<unknown> }> = {};
  for (const t of toolset.tools) {
    out[t.name] = {
      description: t.description,
      inputSchema: options.jsonSchema(t.inputSchema),
      execute: async (input: unknown) => {
        try {
          return await t.execute(input, await resolve());
        } catch (error) {
          // Hand the reason back to the model so it can fix its call.
          return { error: error instanceof Error ? error.message : String(error) };
        }
      },
    };
  }
  return out;
}

/**
 * Runs the tool calls in an Anthropic response and returns the `tool_result` blocks for the next message.
 */
export async function runAnthropicToolCalls<Ctx>(
  toolset: AgentToolset<Ctx>,
  content: readonly { type: string; id?: string; name?: string; input?: unknown }[],
  context: Ctx,
): Promise<{ type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }[]> {
  const results = [];
  for (const block of content) {
    if (block.type !== 'tool_use' || !block.id || !block.name) continue;
    try {
      const result = await toolset.call(block.name, block.input, context);
      results.push({ type: 'tool_result' as const, tool_use_id: block.id, content: JSON.stringify(result) });
    } catch (error) {
      results.push({
        type: 'tool_result' as const,
        tool_use_id: block.id,
        content: error instanceof Error ? error.message : String(error),
        is_error: true,
      });
    }
  }
  return results;
}
