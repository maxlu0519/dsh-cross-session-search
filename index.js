/** Host half: two owner-only JSON routes inside DSH's authenticated API. */

import { ROUTES } from './host/constants.js';
import { createRoutes } from './host/routes.js';

/** The authenticated API carrier is required for both the routes and the UI. */
export const inject = ['connection'];

export function apply(ctx) {
  const routes = createRoutes({
    getSessionQuery: () => ctx.get('sessionQuery'),
    getWorkspaceRegistry: () => ctx.get('workspaceRegistry'),
    log: (entry) => {
      try {
        if (entry && entry.kind === 'error' && entry.status >= 500) {
          const provider = entry.details && entry.details.providerCode ? ` ${entry.details.providerCode}` : '';
          ctx.logger?.warn?.(`[cross-session-search] ${entry.code}${provider}`);
        }
      } catch {
        // logging must never change the response
      }
    },
  });

  ctx.effect(() => {
    const disposers = [];
    try {
      disposers.push(ctx.connection.fetch.register({
        path: ROUTES.meta,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: routes.meta,
      }));
      disposers.push(ctx.connection.fetch.register({
        path: ROUTES.search,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: routes.search,
      }));
    } catch (error) {
      for (const dispose of disposers) void dispose();
      throw error;
    }
    return async () => {
      await Promise.allSettled(disposers.map((dispose) => dispose()));
    };
  }, 'cross-session-search: routes');
}
