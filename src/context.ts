import type { Env } from "./env";

export interface RequestContext {
  env: Env;
  ctx: ExecutionContext;
}

const contexts = new WeakMap<Request, RequestContext>();

export function bindRequestContext(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): void {
  contexts.set(request, { env, ctx });
}

export function getRequestContext(request: Request): RequestContext {
  const context = contexts.get(request);
  if (!context) throw new Error("No request context");
  return context;
}

/** Keeps work alive after the response is sent; logs failures instead of throwing. */
export function waitUntilForRequest(
  request: Request,
  promise: Promise<unknown>,
): void {
  const safe = promise.catch((error) => {
    console.error(
      JSON.stringify({ event: "background_failed", error: `${error}` }),
    );
  });
  const context = contexts.get(request);
  if (!context) {
    void safe;
    return;
  }
  try {
    context.ctx.waitUntil(safe);
  } catch {
    // Called after the request context closed; let the promise settle.
    void safe;
  }
}
