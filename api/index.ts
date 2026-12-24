import { Hono } from 'hono';
import { app } from '../src/index';
import type { Env } from '../src/types';

export const config = {
  runtime: 'edge',
};

interface VercelEdgeEvent {
  waitUntil?: (promise: Promise<unknown>) => void;
}

export default async function handler(req: Request, event?: VercelEdgeEvent): Promise<Response> {
  const execCtx = {
    waitUntil(promise: Promise<unknown>) {
      const safePromise = promise.catch((err) => {
        console.error('Background task error (Vercel Edge):', err);
      });
      if (event && typeof event.waitUntil === 'function') {
        event.waitUntil(safePromise);
      }
    },
    passThroughOnException() {
      // No-op en Vercel Edge Runtime
    },
    props: {},
  } as unknown as ExecutionContext;

  return (app as Hono<{ Bindings: Env }>).fetch(req, {} as Env, execCtx);
}
