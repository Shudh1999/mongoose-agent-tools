import type { Model } from 'mongoose';

/** A JSON Schema object, as sent to an LLM provider or MCP client. */
export type JsonSchema = { [key: string]: unknown };

/** Operations an agent may be given on a model. */
export type Operation = 'find' | 'get' | 'count' | 'aggregate' | 'create' | 'update';

/** A filter object that is merged into every query, built from the caller's context. */
export type ScopeFilter = Record<string, unknown>;

export interface ModelToolConfig<Ctx = unknown> {
  /** The Mongoose model to expose. */
  model: Model<any>;
  /**
   * Prefix for the tool names. Defaults to the model name in snake_case,
   * so `OrderItem` gives `order_item_find`, `order_item_get` and so on.
   */
  name?: string;
  /** What this collection holds, in plain words. Shown to the model. */
  description?: string;
  /**
   * Paths the agent may read, filter and sort on. Defaults to every schema path
   * except `__v`, `hidden` paths and paths declared with `select: false`.
   */
  fields?: string[];
  /** Paths the agent can never read, filter, sort or write, even inside subdocuments. */
  hidden?: string[];
  /**
   * Filter added to every query, built from the caller's context, for example
   * `(ctx) => ({ tenantId: ctx.tenantId })`. The agent cannot remove or widen it.
   * A scope that returns `null`, `undefined` or a value that is `undefined` or `null`
   * makes the call fail, so a missing tenant id never turns into "all tenants".
   */
  scope?: (ctx: Ctx) => ScopeFilter | Promise<ScopeFilter>;
  /** Operations to expose. Defaults to the read-only set: find, get, count, aggregate. */
  operations?: Operation[];
  /** Paths that `create` and `update` may set. Required for either operation. */
  writable?: string[];
  /** Largest number of documents one call can return. Default 50. */
  maxLimit?: number;
  /** Documents returned when the agent gives no limit. Default 20. */
  defaultLimit?: number;
  /** Server-side time limit for each query, in milliseconds. Default 5000. */
  maxTimeMS?: number;
}

export interface AuditEvent<Ctx = unknown> {
  tool: string;
  model: string;
  operation: Operation;
  input: unknown;
  context: Ctx;
  ok: boolean;
  error?: string;
  durationMs: number;
  /** Number of documents returned, counted or changed. */
  resultCount?: number;
}

export interface AgentToolsOptions<Ctx = unknown> {
  models: ModelToolConfig<Ctx>[];
  /** Called after every tool call, successful or not. */
  audit?: (event: AuditEvent<Ctx>) => void | Promise<void>;
  /** Longest `$regex` pattern the agent may send. Default 100. */
  maxRegexLength?: number;
  /** Most values in an `$in`, `$nin` or `$all` list. Default 100. */
  maxListLength?: number;
  /** Most stages in an aggregation pipeline. Default 10. */
  maxPipelineStages?: number;
}

export interface AgentTool<Ctx = unknown> {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  model: string;
  operation: Operation;
  /** True when the tool never changes data. */
  readOnly: boolean;
  execute(input: unknown, context: Ctx): Promise<unknown>;
}

export interface AgentToolset<Ctx = unknown> {
  tools: AgentTool<Ctx>[];
  get(name: string): AgentTool<Ctx> | undefined;
  call(name: string, input: unknown, context: Ctx): Promise<unknown>;
}
