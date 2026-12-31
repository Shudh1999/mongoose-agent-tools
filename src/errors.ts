/**
 * An error meant to be shown to the agent, such as "field secret is not available".
 * Errors marked `internal` come from your own configuration (for example a scope that
 * returned no tenant id) and are reported to the agent with a generic message.
 */
export class AgentToolError extends Error {
  readonly internal: boolean;
  constructor(message: string, options: { internal?: boolean; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AgentToolError';
    this.internal = options.internal ?? false;
  }
}

/** The message that is safe to hand back to the model for any thrown value. */
export function agentMessage(error: unknown): string {
  if (error instanceof AgentToolError) {
    return error.internal ? 'This tool is not available for the current user.' : error.message;
  }
  const name = (error as { name?: string })?.name;
  if (name === 'CastError') {
    const e = error as { path?: string; value?: unknown };
    return `value ${JSON.stringify(e.value)} is not valid for "${e.path}"`;
  }
  if (name === 'ValidationError') {
    const errors = (error as { errors?: Record<string, { message?: string }> }).errors ?? {};
    const msgs = Object.values(errors).map((e) => e.message).filter(Boolean);
    return msgs.length ? `validation failed: ${msgs.join('; ')}` : 'validation failed';
  }
  if (name === 'MongoServerError' && /time limit|MaxTimeMSExpired/i.test(String((error as Error).message))) {
    return 'the query took too long; narrow the filter or lower the limit';
  }
  return 'the query failed';
}
